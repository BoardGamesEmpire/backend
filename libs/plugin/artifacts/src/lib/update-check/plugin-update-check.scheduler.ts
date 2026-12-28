import { SystemActorScope } from '@bge/actor-context';
import type { Plugin, Prisma } from '@bge/database';
import { DatabaseService } from '@bge/database';
import type { PluginUpdateCheckReading } from '@bge/plugin';
import {
  PluginGrantAuthorityService,
  PluginInstallAuthorityError,
  PluginLifecycleNotFoundError,
  PluginLifecycleTombstonedError,
  updateCheckReadingOf,
} from '@bge/plugin';
import type { BeforeApplicationShutdown, OnApplicationBootstrap } from '@nestjs/common';
import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { describeThrown } from '../receive/describe-thrown';
import { PluginRegistryClient } from '../registry/plugin-registry.client';
import { mapWithLimit } from '../util/map-with-limit';
import { RunTracker } from '../util/run-tracker';
import { loadLivingPlugin } from './load-living-plugin';
import { PluginUpdateChecker, RegistryReads } from './plugin-update-checker';

/** Due plugins are looked for once at api boot, then every hour (#1099). */
export const PLUGIN_UPDATE_CHECK_TICK_MS = 60 * 60 * 1000;

/** How often a plugin is checked when its manifest names no interval. */
export const PLUGIN_UPDATE_CHECK_DEFAULT_INTERVAL_HOURS = 24;

/**
 * A tick lands a few milliseconds early or late, so a plugin is due this much
 * before its interval has passed; without it 24 hours would stretch to 25.
 */
export const PLUGIN_UPDATE_CHECK_SLACK_MS = 5 * 60 * 1000;

/** How many plugins one run checks at once. */
export const PLUGIN_UPDATE_CHECK_CONCURRENCY = 4;

/** How long shutdown waits for a run in flight before it goes on without it. */
export const PLUGIN_UPDATE_CHECK_SHUTDOWN_WAIT_MS = 5_000;

/** How long shutdown waits to make the plugins it gave up on due again. */
export const PLUGIN_UPDATE_CHECK_RELEASE_WAIT_MS = 2_000;

/** The hourly interval's name, and the reason its system actor records. */
const SCHEDULE_NAME = 'plugin-update-check';

/** What one "check now" came to. */
export interface PluginCheckNowResult {
  /** `superseded` when the plugin changed or another check took over, so nothing was saved. */
  readonly outcome: 'saved' | 'superseded';

  readonly updateCheck: PluginUpdateCheckReading;
}

/**
 * Checks plugins for newer releases (#1099): at boot and every hour, each
 * plugin whose update check is on and whose interval has passed, and one plugin
 * at once when a server admin asks. It only reports: nothing is ever staged or
 * installed.
 *
 * A check is claimed by a conditional write of `lastUpdateCheckAt`, so of
 * several api replicas only one checks each plugin. A check that fails, or that
 * shutdown gives up on, puts that time back, so the plugin is not left reading
 * as checked and is due again; a server killed outright mid-check puts nothing
 * back, and that plugin waits out its interval. A run that fails is logged and
 * the next tries again. Requires `ScheduleModule.forRoot()` in the host for
 * the hourly run, which the api registers.
 */
@Injectable()
export class PluginUpdateCheckScheduler implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(PluginUpdateCheckScheduler.name);

  /** The scheduled runs in flight. Once stopping, no run starts and no further plugin is checked. */
  private readonly runs = new RunTracker();

  /** The claims of scheduled checks still running: each claimed row, with the last check's time it replaced. */
  private readonly unfinished = new Map<Plugin, Date | null>();

  constructor(
    private readonly db: DatabaseService,
    private readonly checker: PluginUpdateChecker,
    private readonly client: PluginRegistryClient,
    private readonly authority: PluginGrantAuthorityService,
    private readonly systemActorScope: SystemActorScope,
  ) {}

  /** Starts the boot run and returns at once: a server restarted more often than hourly would otherwise never check. */
  onApplicationBootstrap(): void {
    void this.runAndLog();
  }

  @Interval(SCHEDULE_NAME, PLUGIN_UPDATE_CHECK_TICK_MS)
  async checkOnInterval(): Promise<void> {
    await this.runAndLog();
  }

  /** Runs before the database pool closes, which is in `onApplicationShutdown`. */
  async beforeApplicationShutdown(): Promise<void> {
    if ((await this.runs.stop(PLUGIN_UPDATE_CHECK_SHUTDOWN_WAIT_MS)) === 'finished') {
      return;
    }

    this.logger.warn(
      `Shutdown stopped waiting for the plugin update check after ${PLUGIN_UPDATE_CHECK_SHUTDOWN_WAIT_MS / 1000} ` +
        'seconds and left its run unfinished. The plugins it did not finish are made due again.',
    );

    const releases = new RunTracker();
    void releases.track(
      Promise.all([...this.unfinished].map(([claimed, previous]) => this.unclaim(claimed, previous))),
    );

    if ((await releases.stop(PLUGIN_UPDATE_CHECK_RELEASE_WAIT_MS)) === 'abandoned') {
      this.logger.warn(
        `Shutdown could not make every unfinished plugin due again in ${PLUGIN_UPDATE_CHECK_RELEASE_WAIT_MS / 1000} ` +
          'seconds. One it left is checked again after its interval.',
      );
    }
  }

  /**
   * One scheduled run, with due plugins judged against `now`, and the number it
   * checked. A run still going when the next comes makes that one a no-op.
   * Public for tests, and needs no actor scope; the boot and hourly runs open a
   * system actor scope named for the schedule.
   */
  async runDue(now: Date): Promise<{ checked: number }> {
    if (this.runs.stopping || this.runs.busy) {
      return { checked: 0 };
    }

    return this.runs.track(this.checkDue(now));
  }

  /**
   * Checks one plugin at once, whether or not its scheduled check is on: the
   * server admin is asking for it. The answer is read from the row after the
   * check, so it never fails on a stored manifest it can't read.
   */
  async checkNow({ actorId, slug }: { actorId: string; slug: string }): Promise<PluginCheckNowResult> {
    if (!(await this.authority.isServerAdmin(actorId))) {
      throw new PluginInstallAuthorityError(actorId);
    }

    const plugin = await loadLivingPlugin(this.db, slug);
    const claimed = await this.claim(plugin, new Date(), {});
    const outcome =
      claimed === null
        ? 'superseded'
        : await this.checkClaimed(claimed, plugin.lastUpdateCheckAt, new RegistryReads(this.client));

    const after = await this.db.plugin.findUnique({ where: { id: plugin.id } });
    if (after === null) {
      throw new PluginLifecycleNotFoundError(plugin.slug);
    }

    if (after.uninstalledAt !== null) {
      throw new PluginLifecycleTombstonedError(after.slug, after.uninstalledAt);
    }

    return { outcome, updateCheck: updateCheckReadingOf(after, this.checker.manifestOf(after)) };
  }

  private async runAndLog(): Promise<void> {
    try {
      await this.systemActorScope.run(SCHEDULE_NAME, () => this.runDue(new Date()));
    } catch (err) {
      this.logger.error(`The plugin update check failed; the next run tries again: ${describeThrown(err)}`);
    }
  }

  private async checkDue(now: Date): Promise<{ checked: number }> {
    const enabled = await this.db.plugin.findMany({ where: { updateCheckEnabled: true, uninstalledAt: null } });
    const reads = new RegistryReads(this.client);
    let checked = 0;

    await mapWithLimit(enabled, PLUGIN_UPDATE_CHECK_CONCURRENCY, async (plugin) => {
      if (this.runs.stopping) {
        return;
      }

      try {
        if (!this.isDue(plugin, now)) {
          return;
        }

        const claimed = await this.claim(plugin, now, { updateCheckEnabled: true });
        if (claimed === null) {
          return;
        }

        this.unfinished.set(claimed, plugin.lastUpdateCheckAt);
        try {
          await this.checkClaimed(claimed, plugin.lastUpdateCheckAt, reads);
          checked += 1;
        } finally {
          this.unfinished.delete(claimed);
        }
      } catch (err) {
        // One plugin's failure never keeps the others from being checked.
        this.logger.error(`Plugin '${plugin.slug}': its update check failed: ${describeThrown(err)}`);
      }
    });

    return { checked };
  }

  private isDue(plugin: Plugin, now: Date): boolean {
    if (plugin.lastUpdateCheckAt === null) {
      return true;
    }

    const hours =
      this.checker.manifestOf(plugin)?.updateCheck?.pollIntervalHours ?? PLUGIN_UPDATE_CHECK_DEFAULT_INTERVAL_HOURS;

    return now.getTime() - plugin.lastUpdateCheckAt.getTime() >= hours * 60 * 60 * 1000 - PLUGIN_UPDATE_CHECK_SLACK_MS;
  }

  /** The check a claim was made for, which gives the claim back when it throws. */
  private async checkClaimed(
    claimed: Plugin,
    previous: Date | null,
    reads: RegistryReads,
  ): Promise<'saved' | 'superseded'> {
    try {
      return await this.checker.check(claimed, previous, reads);
    } catch (err) {
      await this.unclaim(claimed, previous);

      throw err;
    }
  }

  /**
   * Stamps `lastUpdateCheckAt` while it is as `plugin` was read, and answers the
   * row as it is then, carrying this check's stamp; `null` when another check
   * got there first, or when `conditions` no longer hold.
   */
  private async claim(plugin: Plugin, at: Date, conditions: Prisma.PluginWhereInput): Promise<Plugin | null> {
    const previous = plugin.lastUpdateCheckAt;
    // The stamp is what tells one check's claim from another's, so it is always
    // later than the one it replaces, however many claims share a millisecond.
    const stamp = previous === null || at > previous ? at : new Date(previous.getTime() + 1);

    const { count } = await this.db.plugin.updateMany({
      where: { id: plugin.id, uninstalledAt: null, ...conditions, lastUpdateCheckAt: previous },
      data: { lastUpdateCheckAt: stamp },
    });
    if (count === 0) {
      return null;
    }

    try {
      const claimed = await this.db.plugin.findUnique({ where: { id: plugin.id } });

      return claimed === null ? null : { ...claimed, lastUpdateCheckAt: stamp };
    } catch (err) {
      await this.unclaim({ ...plugin, lastUpdateCheckAt: stamp }, previous);

      throw err;
    }
  }

  /**
   * Puts `lastUpdateCheckAt` back to `previous` while it still carries the
   * claim's stamp, so a later check's claim stays. Never rejects: the failure
   * that led here is the one to report.
   */
  private async unclaim(claimed: Plugin, previous: Date | null): Promise<void> {
    try {
      await this.db.plugin.updateMany({
        where: { id: claimed.id, lastUpdateCheckAt: claimed.lastUpdateCheckAt },
        data: { lastUpdateCheckAt: previous },
      });
    } catch (err) {
      this.logger.error(
        `Plugin '${claimed.slug}': the time of its last update check could not be put back: ${describeThrown(err)}`,
      );
    }
  }
}
