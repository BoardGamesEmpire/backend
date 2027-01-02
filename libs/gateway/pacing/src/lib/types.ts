/**
 * Whether an upstream call is live, one a user is waiting on screen for, or
 * background, work that runs as a job. It mirrors the contract's traffic
 * class, which this lib doesn't import (#1006).
 */
export type TrafficClass = 'background' | 'live';

/** The most calls a layer allows in any period of one length, such as 4 in any second. */
export interface WindowConfig {
  /** How many of `max` only live calls may use. */
  liveReserve: number;

  /**
   * How much longer than `periodMs` a call stays counted, since calls can
   * arrive closer together than they were sent. Defaults to 0.
   */
  marginMs?: number;

  max: number;

  /** The period as the upstream states it, which a `limit` signal is matched by. */
  periodMs: number;
}

/** One limit the upstream enforces, such as its store's per network address. */
export interface LayerConfig {
  /** The most calls that may be open at once, and how many of them only live calls may use. */
  inFlight?: { liveReserve: number; max: number };

  /** What a refusal and a signal call the layer. */
  name: string;

  /** Whether each upstream account is counted on its own, or every call to the upstream together. */
  per: 'account' | 'upstream';

  /** The routes that draw on the layer. `'*'` is every route. */
  routes: readonly string[] | '*';

  windows: readonly WindowConfig[];
}

export interface BudgetConfig {
  /** How long before its deadline a live call must be let go, so its answer still arrives in time. Defaults to 0. */
  deadlineMarginMs?: number;

  layers: readonly LayerConfig[];

  /** The longest a live call waits for room. A deadline can only shorten it. */
  maxLiveWaitMs: number;
}

/** One upstream call, or several admitted together, as a DataGateway asks for it. */
export interface BudgetRequest {
  /** The upstream account the call acts for. Needed when a layer counts per account. */
  account?: string;

  /** How many upstream calls to admit, all of them or none. Defaults to 1. */
  cost?: number;

  /**
   * When a live call must have its answer, in milliseconds since the epoch.
   * It means nothing to a background call, which never waits.
   */
  deadline?: number;

  /** Which of the upstream's routes the call takes, which selects the layers it draws on. */
  route: string;

  /** Ends a live call's wait. The call then leaves the queue and uses nothing. */
  signal?: AbortSignal;

  trafficClass: TrafficClass;

  /**
   * How long an earlier attempt at the same live call waited for room. It
   * comes off `maxLiveWaitMs`, so a retry doesn't wait that long again. The
   * call still goes when there is room.
   */
  waitedMs?: number;
}

/** Whether a call may go out now, and if not, when to ask again. */
export type Admission =
  | {
      admitted: true;

      /** Says the call has ended, however it ended. Safe to call more than once. */
      release(): void;
    }
  | {
      admitted: false;

      /** The layer that holds the call back the longest. */
      layer: string;

      /** How long to wait before asking again: a whole number of milliseconds, at least 1. */
      retryAfterMs: number;
    };

/** What an upstream's answer said about its limits. A signal can only tighten the budget. */
export type UpstreamSignal =
  /** The upstream named a limit, such as in a 429's body. `periodMs` is the limit's own period, not the time left in it. */
  | { kind: 'limit'; layer?: string; max: number; periodMs: number }
  /** The upstream said how many calls are left, and maybe when it starts counting again. */
  | { kind: 'remaining'; layer?: string; remaining: number; resetAfterMs?: number }
  /** The upstream refused a call, as with a 429, and maybe said how long to wait. */
  | { kind: 'throttled'; layer?: string; retryAfterMs?: number };

/** What a DataGateway keeps to stay inside its upstream's rate limits. */
export interface UpstreamBudget {
  /**
   * Whether the call may go out. A background call is answered at once. A live
   * call may first wait for room, in the order live calls came.
   *
   * Rejects with the signal's reason when `signal` aborts first, and with a
   * RangeError for a request the configuration can't serve: a route no layer
   * names, a layer that counts per account with no `account`, or a `cost` too
   * large to ever fit.
   */
  admit(request: BudgetRequest): Promise<Admission>;

  /**
   * Learns from what the upstream answered `request`. Call it before
   * `release`, or a waiting call can go out through the slot that frees.
   *
   * A signal that names no layer is about those the route draws on. Only
   * `throttled` may leave it out when there are several. Throws a RangeError
   * for a route the configuration doesn't have, or a layer the route doesn't
   * draw on, never for a number the upstream sent.
   */
  observe(request: BudgetRequest, signal: UpstreamSignal): void;
}
