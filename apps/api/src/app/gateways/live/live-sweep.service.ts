import { AuthService } from '@bge/auth';
import { t } from '@bge/i18n';
import { describeThrown, logFailure } from '@bge/logger';
import type { BaseClientData } from '@bge/shared';
import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Http } from '@status/codes';
import type { Socket } from 'socket.io';
import { authenticatedNamespaces } from '../base/authenticated.gateway';
import { connectionCredential } from '../base/ws-session';
import { WsTranslator } from '../base/ws-translator';
import { refuseSocket, wsErrorPayload } from '../filters';
import { LiveDeadlineMissed, withDeadline } from './live-deadline';
import { followedLiveTopics } from './live-recheck-targets';
import { LiveRecheck } from './live-recheck.service';

/**
 * How often the live sweep runs (#1537). A constant, not a setting: nothing
 * needs to tune it yet, and it is one setting fewer for an operator to know
 * about.
 */
export const LIVE_SWEEP_INTERVAL_MS = 5 * 60_000;

/** The name the sweep's interval is registered under in `SchedulerRegistry` (#1537). */
export const LIVE_SWEEP_INTERVAL_NAME = 'live-sweep';

/**
 * The live namespace's name as socket.io gives it, `LiveGateway`'s
 * `namespace: 'live'` with the leading slash socket.io adds (#1537). The
 * access half re-checks only sockets on this namespace. The sweep specs'
 * access re-checks fail if the two ever differ.
 */
const LIVE_NAMESPACE_NAME = '/live';

/**
 * How many sessions a sweep looks up at once (#1537). A sweep reads the
 * session of every socket on this api process from the session store, which
 * every request reads its own session from too. Started all at once, a
 * sweep of thousands of sessions would queue the requests being served
 * behind it; a few at a time, it still finishes far inside its interval.
 *
 * The limit is the process's, not one sweep's: a lookup that missed
 * {@link LIVE_SWEEP_LOOKUP_DEADLINE_MS} counts against it until it answers,
 * so a store that stopped answering is never sent more than this many.
 */
export const LIVE_SWEEP_SESSION_CONCURRENCY = 10;

/**
 * How long a sweep waits for one session lookup (#1537). The session store
 * shares the cache's Redis client, which sets no command timeout, so a store
 * that keeps the connection open and stops answering would otherwise hold
 * the sweep, and its access half with it, until it answered. A lookup past
 * it counts as one that failed: its sockets stay open. Generous, as a
 * re-check's deadline is, so that only a stalled lookup reaches it.
 */
export const LIVE_SWEEP_LOOKUP_DEADLINE_MS = 30_000;

/** What a sweep's session half leaves for the rest of the sweep. */
interface SessionSweep {
  /** The refusals under way, each of which resolves once its socket is closed. Never reject. */
  readonly closing: Promise<void>[];

  /** The sessions whose lookup failed, which the sweep reports in one line. */
  readonly failed: FailedLookups;

  /** The sockets whose session has ended, which the access half passes over. */
  readonly refused: Set<Socket>;

  /**
   * Set once a lookup misses its deadline, or when an earlier sweep's
   * lookups leave the limit no room. The sessions not yet looked up then
   * count as failed without a lookup: a store that left one lookup
   * unanswered likely leaves the rest so too, and waiting out a deadline for
   * each would hold the access half for as long.
   */
  stalled: boolean;
}

/** The session lookups of one sweep that failed. */
interface FailedLookups {
  /** Why the first lookup failed, which the sweep's one warning names. */
  first?: unknown;

  /** How many sessions could not be looked up. */
  sessions: number;

  /** How many sockets those sessions hold, which stay open. */
  sockets: number;
}

/**
 * Checks, every few minutes, what changes with no domain event to announce
 * it (#1537): a session that ended with no hook, such as one that expired,
 * and access to a live topic that lapsed, such as a grant that expired.
 *
 * A sweep has two halves:
 *
 * - **Sessions**, on every authenticated namespace, `games/search` as well as
 *   `live`. Each session is looked up once, however many sockets share it,
 *   through the credential its connection authenticated with. A socket whose
 *   session has ended is told so and closed, with the 401 `WsSessionGuard`
 *   refuses a frame with. A lookup that fails, or misses its deadline, keeps
 *   its sockets, as `WsSessionGuard` keeps a socket whose frame's lookup
 *   fails, and the next sweep looks the session up again. Once one misses its
 *   deadline, the sessions left are passed over until the next sweep.
 * - **Access**, on the live namespace alone. Every live subscription of a
 *   socket the session half kept is re-checked, on permissions read fresh,
 *   each user's read once (`LiveRecheck.recheckSubscriptions`).
 *
 * Each half waits for its own previous run, not the other's. Closing an
 * ended session needs only the session store, so a database that stopped
 * answering, which holds a re-check for as long, doesn't keep ended
 * sessions open: the session half still runs on every tick, and only the
 * access half is skipped while the previous one waits.
 *
 * A lookup never refreshes the session: better-auth extends a session it
 * reads once it is older than `updateAge`, so a sweep that refreshed would
 * keep the session of any open tab alive for good. Nor is it answered from
 * a copy cached in a cookie: the session store alone says a session has
 * ended.
 *
 * Each api process sweeps its own sockets.
 */
@Injectable()
export class LiveSweep {
  private readonly logger = new Logger(LiveSweep.name);

  /** Set while a sweep's session half runs, so that no second one starts before it ends. */
  private lookingUpSessions = false;

  /** Set while a sweep's access half runs, so that no second one starts before it ends. */
  private recheckingAccess = false;

  /**
   * Session lookups started on this process that have not answered, past
   * their deadline or not. A sweep starts only as many at once as
   * {@link LIVE_SWEEP_SESSION_CONCURRENCY} leaves room for.
   */
  private unansweredLookups = 0;

  constructor(
    private readonly authService: AuthService,
    private readonly recheck: LiveRecheck,
    private readonly translator: WsTranslator,
  ) {}

  /**
   * Starts a sweep and returns at once. The scheduler calls it from a timer,
   * where a throw would go unhandled. The sweep catches its own failures, and
   * the catch here logs one it didn't foresee, since an unhandled rejection
   * would end the process.
   */
  @Interval(LIVE_SWEEP_INTERVAL_NAME, LIVE_SWEEP_INTERVAL_MS)
  tick(): void {
    void this.sweep().catch((error: unknown) => logFailure(this.logger, 'Live sweep failed', error));
  }

  /**
   * Sessions on every authenticated namespace, then live subscriptions. Never rejects.
   *
   * While the previous sweep is still looking sessions up, as when the
   * session store is slow, it does nothing: the sweep under way covers the
   * same sockets, and a second would only add to the load that slowed the
   * first. While the previous sweep is still re-checking live topics, as when
   * the database is slow, it looks sessions up and skips the access half,
   * for the same reason.
   */
  async sweep(): Promise<void> {
    if (this.lookingUpSessions) {
      this.logger.debug('Live sweep skipped: the previous sweep is still looking sessions up');
      return;
    }

    this.lookingUpSessions = true;
    let sockets: Map<string, Socket[]>;
    let sessions: SessionSweep;
    try {
      sockets = this.socketsBySession();
      sessions = await this.sweepSessions(sockets);
    } catch (error) {
      logFailure(this.logger, 'Live sweep failed', error);
      return;
    } finally {
      this.lookingUpSessions = false;
    }

    try {
      await this.recheckAccess(this.liveSubscriptions(sockets, sessions.refused));
      await Promise.all(sessions.closing);
      this.logger.debug(
        `Live sweep checked ${sockets.size} sessions, and found ${sessions.refused.size} sockets whose session had ended`,
      );
    } catch (error) {
      logFailure(this.logger, 'Live sweep failed', error);
    }
  }

  /** Re-checks the live subscriptions the session half kept, unless the previous sweep is still re-checking. */
  private async recheckAccess(subscriptions: { client: Socket; topic: string }[]): Promise<void> {
    if (this.recheckingAccess) {
      this.logger.debug('Live sweep skipped its access half: the previous sweep is still re-checking live topics');
      return;
    }

    this.recheckingAccess = true;
    try {
      await this.recheck.recheckSubscriptions(subscriptions);
    } finally {
      this.recheckingAccess = false;
    }
  }

  /**
   * Every socket on every authenticated namespace, by the id of its session.
   * A socket the handshake never authenticated has none, and is passed over:
   * `AuthenticatedGateway` closes it as it connects.
   */
  private socketsBySession(): Map<string, Socket[]> {
    const bySession = new Map<string, Socket[]>();
    for (const namespace of authenticatedNamespaces()) {
      for (const client of namespace.sockets.values()) {
        const { sessionId }: Partial<BaseClientData> = client.data;
        if (sessionId === undefined) {
          continue;
        }

        const theirs = bySession.get(sessionId);
        if (theirs) {
          theirs.push(client);
        } else {
          bySession.set(sessionId, [client]);
        }
      }
    }

    return bySession;
  }

  /**
   * Looks each session up, as many at a time as
   * {@link LIVE_SWEEP_SESSION_CONCURRENCY} leaves room for, and starts
   * closing the sockets of each that has ended. Resolves once every session
   * has been looked up, or passed over after a lookup stalled, without
   * waiting for those sockets to close.
   */
  private async sweepSessions(sockets: ReadonlyMap<string, readonly Socket[]>): Promise<SessionSweep> {
    const sweep: SessionSweep = {
      closing: [],
      failed: { sessions: 0, sockets: 0 },
      refused: new Set(),
      stalled: false,
    };

    // Lookups an earlier sweep stopped waiting for still hold their place in the limit. With none left, every
    // session is passed over until a sweep finds room.
    const room = LIVE_SWEEP_SESSION_CONCURRENCY - this.unansweredLookups;
    if (room <= 0) {
      sweep.stalled = true;
      sweep.failed.first = new Error(
        `${this.unansweredLookups} session lookups from an earlier sweep have not answered`,
      );
    }

    // One queue of sessions, shared by as many workers as there is room for. Each takes the next session when its
    // last lookup is done, and a lookup past its deadline marks the sweep stalled, so no worker has two unanswered.
    const queue = sockets.values();
    const worker = async (): Promise<void> => {
      for (const theirs of queue) {
        if (sweep.stalled) {
          this.countFailedLookup(sweep.failed, theirs);
        } else {
          await this.sweepSession(theirs, sweep);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.max(room, 1) }, worker));
    this.warnOfFailedLookups(sweep.failed, sockets.size);

    return sweep;
  }

  /**
   * Looks one session up, through the credential its first socket
   * authenticated with, and closes its sockets if it has ended. The sockets
   * of one session share its credential, whichever channel each sent it on.
   * A socket with no credential has no session to find, as `WsSessionGuard`
   * judges it. A lookup that misses {@link LIVE_SWEEP_LOOKUP_DEADLINE_MS}
   * fails, and marks the sweep stalled. Never rejects.
   */
  private async sweepSession(sockets: readonly Socket[], sweep: SessionSweep): Promise<void> {
    const [first] = sockets;
    const credential = connectionCredential(first.handshake);

    if (credential) {
      try {
        // Read from the session store, never a copy cached in a cookie, and without extending the session. The
        // deadline ends the wait, not the read, which settles whenever the store answers.
        const lookup = this.authService.getSessionFromHeaders(credential.headers, {
          disableCookieCache: true,
          disableRefresh: true,
        });

        // The lookup holds its place in the limit until it answers, deadline or not. The rejection reaches the
        // sweep through the deadline's race.
        this.unansweredLookups++;
        const answered = (): void => {
          this.unansweredLookups--;
        };

        void lookup.then(answered, answered);

        const session = await withDeadline(lookup, LIVE_SWEEP_LOOKUP_DEADLINE_MS, 'Live sweep session lookup');
        if (this.authService.isValidSession(session)) {
          return;
        }
      } catch (error) {
        // The session may well be live: it is retried on the next sweep. Counted here and warned of once for the
        // sweep; which session it was goes to debug.
        const { sessionId, userId }: Partial<BaseClientData> = first.data;
        this.logger.debug(
          `Live sweep could not look up a session: userId=${userId} sessionId=${sessionId}: ${describeThrown(error)}`,
        );

        if (error instanceof LiveDeadlineMissed) {
          sweep.stalled = true;
        }

        this.countFailedLookup(sweep.failed, sockets, error);

        return;
      }
    }

    for (const client of sockets) {
      this.refuse(client, sweep);
    }
  }

  /**
   * Counts a session the sweep could not look up, whose sockets stay open.
   * `error` is what the lookup threw. A session passed over after the sweep
   * stalled has none, and why it stalled was recorded first.
   */
  private countFailedLookup(failed: FailedLookups, sockets: readonly Socket[], error?: unknown): void {
    failed.first ??= error;

    failed.sessions++;
    failed.sockets += sockets.length;
  }

  /**
   * Warns once of all the session lookups of a sweep that failed, naming
   * the first failure. Warn, not error: nothing is lost, as each session is
   * looked up again on the next sweep. One line, not one per session: in a
   * session store outage better-auth already logs every failed read, and a
   * line per session every five minutes would say nothing more (#1537).
   */
  private warnOfFailedLookups(failed: FailedLookups, sessions: number): void {
    if (failed.sessions === 0) {
      return;
    }

    this.logger.warn(
      `Live sweep could not look up ${failed.sessions} of ${sessions} sessions; their ${failed.sockets} sockets stay open until the next sweep: ${describeThrown(failed.first)}`,
    );
  }

  /**
   * Tells a socket its session has ended and closes it, as `WsErrorFilter`
   * answers the 401 `WsSessionGuard` refuses a frame with: the same copy,
   * in the connection's locale. A socket that disconnected while its session
   * was looked up is sent nothing.
   */
  private refuse(client: Socket, sweep: SessionSweep): void {
    sweep.refused.add(client);
    if (!client.connected) {
      return;
    }

    const { userId }: Partial<BaseClientData> = client.data;
    this.logger.log(`Live sweep is closing a socket whose session has ended: socketId=${client.id} userId=${userId}`);

    const message = this.translator.forClient(client, t('errors.auth.session_invalid'));
    sweep.closing.push(
      refuseSocket(client, wsErrorPayload(Http.Unauthorized, message)).catch((error: unknown) =>
        logFailure(
          this.logger,
          `Live sweep could not close a socket whose session has ended: socketId=${client.id}`,
          error,
        ),
      ),
    );
  }

  /**
   * Every live subscription of the sockets the session half kept, on the live
   * namespace alone. A live subscription is a room the live namespace joined
   * after a live topic type allowed the subscriber, so a socket elsewhere
   * follows no live topic, even in a room whose name looks like one: no
   * other namespace's code is held to that check, and re-checking one there
   * would ask a live topic type to judge a room it never let anyone into
   * (#1537).
   */
  private liveSubscriptions(
    sockets: ReadonlyMap<string, readonly Socket[]>,
    refused: ReadonlySet<Socket>,
  ): { client: Socket; topic: string }[] {
    return [...sockets.values()]
      .flat()
      .filter((client) => client.nsp.name === LIVE_NAMESPACE_NAME && client.connected && !refused.has(client))
      .flatMap((client) => followedLiveTopics(client).map((topic) => ({ client, topic })));
  }
}
