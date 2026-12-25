import { SystemActorScope } from '@bge/actor-context';
import type { PluginNotRunningReason, Prisma } from '@bge/database';
import { DatabaseService, PLUGIN_LOAD_STALE_MS } from '@bge/database';
import { logFailure } from '@bge/logger';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { BeforeApplicationShutdown, Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { createId } from '@paralleldrive/cuid2';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN } from '../plugin-module.options';
import { lockPluginArtifact, PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS } from './plugin-artifact-lock';

/** How often a process refreshes the heartbeat of its load records (#1094). */
export const PLUGIN_LOAD_HEARTBEAT_MS = 60_000;

/**
 * How long shutdown waits for a write in flight before it deletes this
 * process's load records anyway (#1083). The api's shutdown has no deadline
 * of its own, so a write that never settles would otherwise hold up every
 * other shutdown hook. The same wait the artifact sweep gives its run.
 */
export const PLUGIN_LOAD_SHUTDOWN_WAIT_MS = 5_000;

/**
 * A plugin artifact this process recorded loading, which install it is, when,
 * and whether the load completed; or a plugin it skipped, and why.
 */
interface LoadRecord {
  /** The plugin row's `installedAt` the loader read (#1083). */
  readonly installedAt: Date;

  readonly loadedAt: Date;

  /**
   * Why this process is not running the plugin (#197), `null` for a load.
   * Held in memory like the rest, so a rewrite brings the row back with its
   * reason.
   */
  readonly notRunningReason: PluginNotRunningReason | null;

  /** Whether the plugin's product is registered in this process (#1083). */
  readonly ready: boolean;

  readonly sha256: PluginArtifactSha256;
}

/** A load about to begin, as the loader read it from the plugin row. */
export interface LoadToRecord {
  readonly installedAt: Date;
  readonly pluginId: string;
  readonly sha256: PluginArtifactSha256;
  readonly slug: string;
}

/**
 * Records, per process, which plugin artifact each loaded plugin runs
 * (#1094), so the artifact sweep never removes code a running process still
 * uses. One `PluginProcessLoad` row per (process, plugin): written before the
 * loader reads the plugin's directory, marked ready once the plugin's product
 * is registered, refreshed every minute, deleted at a clean shutdown. A
 * plugin the loader skips gets a row too, never ready, naming why (#197). The
 * install marker and readiness are what a process that doesn't load the
 * plugin reads to learn whether one that does has it loaded (#1083).
 *
 * A process whose `app.close()` stops serving before the shutdown hooks run
 * calls `withdrawLoadRecords()` itself, ahead of `app.close()`. The
 * coordinator does: Nest closes a microservice's gRPC server first, and for
 * as long as the hooks then take, a gateway worker reading a ready record
 * would dial a server that is gone and count each failure against the plugin
 * DataGateway (#1083).
 *
 * The coordinator has the same gap at startup: Nest runs the bootstrap hooks,
 * where the plugins load, before the gRPC server listens. So its records say
 * ready only once it calls `markServing()`, after it listens
 * (`readyOnceServing`, #1083).
 *
 * The recorder also holds every record in memory, and the heartbeat writes a
 * missing one again. A row can go missing while the process still runs its
 * code: its first write failed, or the database was out of reach for five
 * minutes and a sweep deleted the row as stale. Without the rewrite, an
 * update or an uninstall would leave that code's directory unprotected until
 * the process restarts.
 *
 * Every write takes the lock on the record's checksum first (#1180), which
 * the artifact sweep takes too before it asks what still names a directory.
 * So the sweep either sees the record, or has moved the directory away before
 * the record is written.
 *
 * Its work happens at boot, on a timer and at shutdown, outside any request,
 * so it reaches `DatabaseService` directly and runs the timer and shutdown
 * writes in a system actor scope, as the boot load does; the scope opens its
 * own CLS context, so it works inside an `@Interval` callback and a shutdown
 * hook. `record()` runs inside the loader's `plugin-boot-load` scope.
 */
@Injectable()
export class PluginLoadRecorder implements BeforeApplicationShutdown {
  private readonly logger = new Logger(PluginLoadRecorder.name);

  /** Names this process in every row it writes; new on each start. */
  readonly processId: string = createId();

  /** What this process recorded, by slug: the rows the heartbeat keeps in place. */
  private readonly loads = new Map<string, LoadRecord>();

  /**
   * Set when a row may hold a value older than the record in memory: a
   * write of it failed, or `record()` or `markReady()` wrote it while a
   * heartbeat rewrite was under way, whose write of the older record can
   * land after theirs, or a write of it began while another of it was still
   * in flight (see `writing`). The row still exists and refreshes, so the
   * count of refreshed rows can't show it. Cleared as the heartbeat starts
   * writing every record again.
   */
  private rewritePending = false;

  /**
   * How many writes of each slug's row are in flight. Two of one row can
   * land in either order, so the row may end up holding the older of them
   * (#197): a plugin's process can go and come back faster than a slow write
   * settles, and nothing waits for the not-ready write before the ready one.
   */
  private readonly writing = new Map<string, number>();

  /** True while the heartbeat writes every record again; only one rewrite runs at a time. */
  private rewriting = false;

  /** Set once shutdown begins: nothing is recorded, marked or refreshed after it. */
  private stopping = false;

  /** The ticks and writes in flight, which shutdown waits for before it deletes the rows. */
  private readonly inFlight = new Set<Promise<unknown>>();

  /** The withdrawal once begun, so a second call waits for it instead of deleting again. */
  private withdrawal?: Promise<void>;

  /**
   * Whether a load marked ready may say so in its row (#1083): from the
   * start, unless the host says when it serves (`readyOnceServing`), and
   * then from `markServing()` on.
   */
  private serving: boolean;

  constructor(
    private readonly db: DatabaseService,
    private readonly systemActorScope: SystemActorScope,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {
    this.serving = options.readyOnceServing !== true;
  }

  /**
   * Records a load about to begin, and answers whether to go on with it. An
   * upsert, so a restarted plugin's record and a reload both land on the one
   * (process, slug) row. Not ready: the load has only begun.
   *
   * Answers false, and records nothing, when the plugin row no longer names
   * this install and artifact, or is switched off or uninstalled (#1180): an
   * update approved since the loader read the row leaves nothing naming the
   * old artifact, and the sweep may have removed it already.
   *
   * The record is held in memory only once its write has ended, not while it
   * waits for the lock. A heartbeat would write one held earlier without
   * asking the plugin row, and then refresh it for as long as the process
   * runs. It is held after a failed write too, so the next heartbeat repairs
   * it; the failure still rejects, so the loader can log it. Once shutdown
   * has begun it records nothing and answers true.
   */
  async record({ installedAt, pluginId, sha256, slug }: LoadToRecord): Promise<boolean> {
    if (this.stopping) {
      return true;
    }

    const load: LoadRecord = { sha256, installedAt, ready: false, notRunningReason: null, loadedAt: new Date() };

    try {
      if (!(await this.writeNow(slug, load, load.loadedAt, pluginId))) {
        return false;
      }
    } catch (err) {
      this.hold(slug, load);
      // Again, now that it is held: a heartbeat since the write failed has
      // found nothing here to write.
      this.rewritePending = true;
      throw err;
    }

    this.hold(slug, load);

    return true;
  }

  /**
   * Records a plugin this process loads the category of but is not running,
   * and why (#197): the row is never ready, so no reader takes the plugin as
   * loaded, and it carries the reason the inventory reports. The heartbeat
   * keeps it fresh and writes it again if it goes missing, as it does every
   * record. Unlike a load, it asks nothing of the plugin row, so it is held in
   * memory before it is written. A failure rejects, as `record()` does; once
   * shutdown has begun it records nothing.
   */
  async recordNotRunning(
    slug: string,
    sha256: PluginArtifactSha256,
    installedAt: Date,
    reason: PluginNotRunningReason,
  ): Promise<void> {
    if (this.stopping) {
      return;
    }

    const load: LoadRecord = { sha256, installedAt, ready: false, notRunningReason: reason, loadedAt: new Date() };
    this.hold(slug, load);

    await this.writeNow(slug, load, load.loadedAt);
  }

  /** Holds a record in memory, for the heartbeat to keep in place; none once shutdown has dropped them. */
  private hold(slug: string, load: LoadRecord): void {
    if (this.stopping) {
      return;
    }

    this.loads.set(slug, load);
    this.flagIfRewriting();
  }

  /**
   * Marks a recorded load ready once the plugin's product is registered
   * (#1083): from then on the row tells other processes this install is
   * loaded here. Held in memory first, so the next heartbeat repairs a failed
   * write; a failure still rejects. A slug this process never
   * recorded has no row to mark, and once shutdown has begun none is marked.
   */
  async markReady(slug: string): Promise<void> {
    await this.mark(slug, true);
  }

  /**
   * Marks a recorded load not ready again (#197): the plugin stays loaded,
   * but its separate process has gone, and until the next one has loaded it
   * nothing here runs it, so no other process may take it as loaded.
   * `markReady()` says so again once one does. The record itself stays, and
   * with it the artifact's directory. Held in memory first and repaired by
   * the next heartbeat, as `markReady()` is; a failure still rejects. A slug
   * this process never recorded has no row to mark, and once shutdown has
   * begun none is marked.
   */
  async markNotReady(slug: string): Promise<void> {
    await this.mark(slug, false);
  }

  private async mark(slug: string, ready: boolean): Promise<void> {
    const recorded = this.loads.get(slug);

    if (this.stopping || recorded === undefined) {
      return;
    }

    const load: LoadRecord = { ...recorded, ready };
    this.hold(slug, load);

    await this.writeNow(slug, load, new Date());
  }

  /**
   * Says this process now serves (#1083). A host whose options set
   * `readyOnceServing` calls it once its server listens: until then its rows
   * say not ready whatever the loads in memory say, and from here on a load
   * marked ready says so in its row. The loads already marked ready are
   * written ready now.
   *
   * It never rejects, since the host calls it once it is already serving and
   * a rejection would fail the boot: a write that fails is logged, and the
   * next heartbeat writes it again. Once shutdown has begun nothing is
   * written, and a second call does nothing.
   */
  async markServing(): Promise<void> {
    if (this.serving || this.stopping) {
      return;
    }

    this.serving = true;
    this.flagIfRewriting();
    const now = new Date();

    for (const [slug, load] of this.loads) {
      if (!load.ready) {
        continue;
      }

      try {
        await this.writeNow(slug, load, now);
      } catch (err) {
        logFailure(
          this.logger,
          `Failed to record that plugin '${slug}' is served; the next heartbeat writes it again`,
          err,
        );
      }
    }
  }

  /**
   * Refreshes this process's rows with one `updateMany`. When it touches
   * fewer rows than the process recorded, some are missing; when that
   * happens, or a row may hold an older value than memory (see
   * `rewritePending`), every record is written again with its original load
   * time. Swallows its own errors so a tick cannot crash the scheduler; the
   * next tick tries again.
   *
   * `@Interval` does not wait for a tick to finish, and every tick sends the
   * refresh whatever earlier ticks are doing: a write that never settles
   * must not stop the refresh, or the rows go stale while this process still
   * runs their code. Only the rewrite runs one at a time: two at once would
   * let the first to finish clear `rewriting` while the other still writes
   * older records. A tick that needs a rewrite while one runs leaves the
   * need pending for a later tick and warns, so a stuck rewrite shows. Nothing
   * runs once shutdown has begun. Requires `ScheduleModule.forRoot()` in the
   * host.
   */
  @Interval('plugin-load-heartbeat', PLUGIN_LOAD_HEARTBEAT_MS)
  async heartbeat(): Promise<void> {
    if (this.stopping) {
      return;
    }

    await this.track(this.tick());
  }

  private async tick(): Promise<void> {
    try {
      await this.systemActorScope.run('plugin-load-heartbeat', async () => {
        const now = new Date();
        const { count } = await this.db.pluginProcessLoad.updateMany({
          where: { processId: this.processId },
          data: { heartbeatAt: now },
        });

        if (count >= this.loads.size && !this.rewritePending) {
          return;
        }

        // Kept pending, whether it came from the count or the flag, so the
        // first tick after the running rewrite ends does it.
        if (this.rewriting) {
          this.rewritePending = true;
          this.logger.warn(
            'A plugin load record rewrite is still under way from an earlier heartbeat; ' +
              'the rewrite this one needs waits for a later heartbeat.',
          );
          return;
        }

        // Cleared before the writes, so a write that fails during them, or
        // a `record()` or `markReady()` that lands among them, leaves it set
        // for the next tick.
        this.rewritePending = false;
        this.rewriting = true;

        try {
          // Each record is read from memory as the loop reaches it, so one
          // marked ready before then is written ready. A row that fails is
          // logged and left pending for the next tick (see `writeNow`), and
          // the rows after it are still written: one that can't be written
          // must not keep another, a plugin whose process has gone, saying
          // ready (#197).
          for (const [slug, load] of this.loads) {
            try {
              await this.writeNow(slug, load, now);
            } catch (err) {
              logFailure(this.logger, `Failed to write plugin '${slug}'s load record again`, err);
            }
          }
        } finally {
          this.rewriting = false;
        }
      });
    } catch (err) {
      logFailure(this.logger, 'Plugin load heartbeat failed', err);
    }
  }

  /**
   * `app.close()` runs this hook; `apps/api/src/main.ts` handles its own
   * signals and calls it, and no `enableShutdownHooks()` is needed. The api
   * relies on the hook alone: its HTTP server closes after the hooks run. A
   * process that called `withdrawLoadRecords()` before `app.close()` has
   * nothing left to do here, and this waits for that withdrawal.
   */
  async beforeApplicationShutdown(): Promise<void> {
    await this.withdrawLoadRecords();
  }

  /**
   * Withdraws this process's plugin load records: what a clean shutdown
   * does, callable ahead of `app.close()` by a process that stops serving
   * before its shutdown hooks run (see the class comment). Safe to call more
   * than once: every call after the first waits for the first, and nothing
   * is deleted twice.
   *
   * A row left behind misleads twice: the sweep keeps its artifact
   * directory, and a process that reads the rows (the gateway worker routing
   * to the coordinator, the api deciding a cold enable, #1083) takes this
   * plugin as loaded by a process that has stopped, for up to
   * `PLUGIN_LOAD_STALE_MS`, with no process left to correct it. So this
   * first stops everything that writes (`record`, `markReady` and the
   * heartbeat do nothing from here on, and the records in memory are
   * dropped), then waits for the tick and writes already in flight, and only
   * then deletes, so no write lands after the delete.
   *
   * The wait is bounded by `PLUGIN_LOAD_SHUTDOWN_WAIT_MS`, so a write that
   * never settles cannot hold up the other shutdown hooks; that write may
   * still land after the delete, and its row goes stale as above. A failed
   * delete is logged, not thrown, for the same reason, and its rows go stale
   * the same way. The database pool ends in `onApplicationShutdown`, after
   * this resolves, so the writes waited for finish on a live pool.
   */
  withdrawLoadRecords(): Promise<void> {
    this.withdrawal ??= this.withdraw();

    return this.withdrawal;
  }

  private async withdraw(): Promise<void> {
    this.stopping = true;
    this.loads.clear();
    await this.settleInFlight();

    try {
      await this.systemActorScope.run('plugin-load-shutdown', () =>
        this.db.pluginProcessLoad.deleteMany({ where: { processId: this.processId } }),
      );
    } catch (err) {
      logFailure(this.logger, 'Failed to delete plugin load records', err);
    }
  }

  /**
   * Waits for the ticks and writes in flight, for up to
   * `PLUGIN_LOAD_SHUTDOWN_WAIT_MS`. The timer is unreferenced, so it never
   * keeps the process alive by itself.
   */
  private async settleInFlight(): Promise<void> {
    if (this.inFlight.size === 0) {
      return;
    }

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'abandoned'>((resolve) => {
      timer = setTimeout(() => resolve('abandoned'), PLUGIN_LOAD_SHUTDOWN_WAIT_MS);
      timer.unref();
    });

    try {
      const outcome = await Promise.race([Promise.allSettled(this.inFlight).then(() => 'settled' as const), deadline]);

      if (outcome === 'abandoned') {
        this.logger.warn(
          `Shutdown stopped waiting for a plugin load record write after ${PLUGIN_LOAD_SHUTDOWN_WAIT_MS / 1000} ` +
            'seconds. If it lands after the records are deleted, its row goes stale and is ignored after ' +
            `${PLUGIN_LOAD_STALE_MS / 60_000} minutes.`,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Holds `work` in `inFlight` until it settles, so shutdown can wait for it. */
  private async track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);

    try {
      return await work;
    } finally {
      this.inFlight.delete(work);
    }
  }

  /**
   * A write that started while a rewrite was under way can be overtaken by
   * the rewrite's write of the older record, so the next heartbeat writes
   * every record again.
   */
  private flagIfRewriting(): void {
    if (this.rewriting) {
      this.rewritePending = true;
    }
  }

  /**
   * Writes one record, and leaves a failure for the next heartbeat to
   * repair, as it leaves a write that began while another of the same row
   * was in flight: whichever of the two lands last stays in the row. Answers
   * as `write` does.
   */
  private async writeNow(slug: string, load: LoadRecord, heartbeatAt: Date, pluginId?: string): Promise<boolean> {
    const alreadyWriting = this.writing.get(slug) ?? 0;

    if (alreadyWriting > 0) {
      this.rewritePending = true;
    }

    this.writing.set(slug, alreadyWriting + 1);

    try {
      return await this.track(this.write(slug, load, heartbeatAt, pluginId));
    } catch (err) {
      this.rewritePending = true;
      throw err;
    } finally {
      const stillWriting = (this.writing.get(slug) ?? 1) - 1;

      if (stillWriting > 0) {
        this.writing.set(slug, stillWriting);
      } else {
        this.writing.delete(slug);
      }
    }
  }

  /**
   * The one place a load record is written, under its checksum's lock (#1180).
   * With a `pluginId`, it asks first whether that plugin row still names the
   * load, and answers false without writing when it doesn't.
   */
  private async write(slug: string, load: LoadRecord, heartbeatAt: Date, pluginId?: string): Promise<boolean> {
    return this.db.$transaction(
      async (tx) => {
        await lockPluginArtifact(tx, load.sha256);

        if (pluginId !== undefined && !(await this.isStillNamed(tx, pluginId, load))) {
          return false;
        }

        await this.upsert(tx, slug, load, heartbeatAt);

        return true;
      },
      { timeout: PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS },
    );
  }

  /** Whether the plugin row is a living, switched-on one that names this install and artifact. */
  private async isStillNamed(
    tx: Prisma.TransactionClient,
    pluginId: string,
    { installedAt, sha256 }: LoadRecord,
  ): Promise<boolean> {
    const plugin = await tx.plugin.findFirst({
      where: { id: pluginId, enabled: true, uninstalledAt: null, installedSha256: sha256, installedAt },
      select: { id: true },
    });

    return plugin !== null;
  }

  private async upsert(
    tx: Prisma.TransactionClient,
    slug: string,
    { sha256, installedAt, ready, notRunningReason, loadedAt }: LoadRecord,
    heartbeatAt: Date,
  ): Promise<void> {
    const processRole = this.options.processRole;
    // Read as the write is sent, after the wait for the lock, so a rewrite
    // that reaches a record after `markServing()` writes it ready.
    const readyHere = ready && this.serving;

    await tx.pluginProcessLoad.upsert({
      where: { processId_slug: { processId: this.processId, slug } },
      create: {
        processId: this.processId,
        processRole,
        slug,
        sha256,
        installedAt,
        ready: readyHere,
        notRunningReason,
        loadedAt,
        heartbeatAt,
      },
      // The reason goes in the update too, so a load after a skip clears it.
      update: { processRole, sha256, installedAt, ready: readyHere, notRunningReason, loadedAt, heartbeatAt },
    });
  }
}
