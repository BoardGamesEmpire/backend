import { Counter } from './counter.js';
import type {
  Admission,
  BudgetConfig,
  BudgetRequest,
  LayerConfig,
  TrafficClass,
  UpstreamBudget,
  UpstreamSignal,
} from './types.js';

/** The longest delay a timer can hold, about 24 days. Node turns a longer one into 1 ms. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** A layer and what it counts: one counter for the upstream, or one for each upstream account. */
class Layer {
  private readonly perAccount = new Map<string, Counter>();
  private readonly shared: Counter | undefined;

  constructor(readonly config: LayerConfig) {
    this.shared = config.per === 'upstream' ? new Counter(config) : undefined;
  }

  /** The counter a call is counted by, made when its account is first seen. */
  counterFor(account: string | undefined): Counter {
    if (this.shared) {
      return this.shared;
    }

    if (!account) {
      throw new RangeError(`Layer '${this.config.name}' counts per account, and the request names none`);
    }

    const known = this.perAccount.get(account);

    if (known) {
      return known;
    }

    const counter = new Counter(this.config);
    this.perAccount.set(account, counter);

    return counter;
  }

  /**
   * Forgets each account whose windows have emptied, and with it any limit
   * learned for the account: the next 429 teaches that again, and a limit the
   * upstream has raised since is noticed (#1006). An account in `waitedOn`
   * stays, or the call waiting on it would be counted where no later call
   * looks. The shared counter always stays.
   */
  dropIdle(now: number, waitedOn: ReadonlySet<Counter>): void {
    for (const [account, counter] of this.perAccount) {
      if (!waitedOn.has(counter) && counter.isIdle(now)) {
        this.perAccount.delete(account);
      }
    }
  }
}

/** A call from when it is asked for until it is answered. */
interface Call {
  /** Settles the promise `admit` gave. */
  answer(admission: Admission): void;

  readonly cost: number;

  /** One for each layer it draws on. */
  readonly counters: readonly Counter[];

  /** When it stops waiting. A background call never waits, so this is when it came. */
  readonly giveUpAt: number;

  /** The last moment it can go out and still be answered by its deadline. Infinity without one. */
  readonly lastUsefulAt: number;

  readonly trafficClass: TrafficClass;
}

class LayeredBudget implements UpstreamBudget {
  private readonly deadlineMarginMs: number;
  private readonly layers: readonly Layer[];
  private readonly maxLiveWaitMs: number;

  /** Wakes the budget when a waiting call may go, or gives up. Unset while none waits. */
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** The calls not answered yet, in the order they came. */
  private waiting: Call[] = [];

  constructor({ deadlineMarginMs = 0, layers, maxLiveWaitMs }: BudgetConfig) {
    this.deadlineMarginMs = deadlineMarginMs;
    this.layers = layers.map((layer) => new Layer(layer));
    this.maxLiveWaitMs = maxLiveWaitMs;
  }

  async admit(request: BudgetRequest): Promise<Admission> {
    const now = performance.now();
    const { account, cost = 1, deadline = Infinity, signal, trafficClass, waitedMs = 0 } = request;
    const layers = this.layersOn(request.route);

    assertCost(cost, trafficClass, layers);
    assertDeadline(deadline);
    assertWait("A call's waitedMs", waitedMs);

    // Before the call's own counters are looked up, or an account's first call would lose its new one.
    this.dropIdleAccounts(now);

    const counters = layers.map((layer) => layer.counterFor(account));

    // After every check of the request, so a mistake in one shows whether or not its call was cancelled.
    signal?.throwIfAborted();

    // The deadline is wall-clock time and everything else here is not, so a
    // clock set back or forward while the call waits moves nothing.
    const lastUsefulAt = trafficClass === 'live' ? now + (deadline - Date.now()) - this.deadlineMarginMs : Infinity;
    const longestWaitMs = Math.max(0, this.maxLiveWaitMs - waitedMs);
    const giveUpAt = trafficClass === 'live' ? Math.min(now + longestWaitMs, lastUsefulAt) : now;

    return new Promise((resolve, reject) => {
      const cancel = (): void => {
        signal?.removeEventListener('abort', cancel);
        this.waiting = this.waiting.filter((other) => other !== call);
        reject(signal?.reason);
        this.pump(performance.now());
      };

      const call: Call = {
        answer: (admission) => {
          signal?.removeEventListener('abort', cancel);
          resolve(admission);
        },
        cost,
        counters,
        giveUpAt,
        lastUsefulAt,
        trafficClass,
      };

      signal?.addEventListener('abort', cancel);
      this.waiting.push(call);
      this.pump(now);
    });
  }

  observe(request: BudgetRequest, signal: UpstreamSignal): void {
    const now = performance.now();
    const counters = this.layersReached(request, signal).map((layer) => layer.counterFor(request.account));
    const usable = usableSignal(signal);

    if (!usable) {
      return;
    }

    for (const counter of counters) {
      counter.observe(now, usable);
    }

    this.pump(now);
  }

  /**
   * Answers every call that can be answered now. It runs whenever that may have
   * changed: a call came or was cancelled, a slot came free, the upstream said
   * something about its limits, or the timer woke.
   */
  private pump(now: number): void {
    let admittedAny = true;

    // A call let through can use room that an older one waiting on another
    // layer needs too, so the rest are asked again until none goes.
    while (admittedAny) {
      admittedAny = this.answerInTurn(now);
    }

    this.setTimer(now);
  }

  /** Asks each waiting call once, oldest first, and says whether any was admitted. */
  private answerInTurn(now: number): boolean {
    const held = new Set<Counter>();
    const unanswered: Call[] = [];
    let admittedAny = false;

    for (const call of this.waiting) {
      const admission = this.decide(call, now, held);

      if (admission) {
        call.answer(admission);
        admittedAny ||= admission.admitted;
      } else {
        unanswered.push(call);
      }
    }

    this.waiting = unanswered;

    return admittedAny;
  }

  /**
   * The call's answer, or undefined while it waits. A call that waits holds
   * the counters it waits on, so no later call takes the room it is waiting
   * for. It leaves the rest alone: one account at its own limit must not stop
   * the others that share a layer with it (#1006).
   */
  private decide(call: Call, now: number, held: Set<Counter>): Admission | undefined {
    // Even with room, it would spend budget on an answer no one can use.
    if (now > call.lastUsefulAt) {
      return refusal(call, now, held);
    }

    const waitsOn = call.counters.filter((counter) => held.has(counter) || !fits(call, counter, now));

    // Before its longest wait is checked: a timer wakes just after the time it
    // was set for, so a call whose room comes right then would be refused.
    if (waitsOn.length === 0) {
      return this.take(call, now);
    }

    if (now >= call.giveUpAt || windowsReadyAt(call, now) > call.giveUpAt) {
      return refusal(call, now, held);
    }

    for (const counter of waitsOn) {
      held.add(counter);
    }

    return undefined;
  }

  /**
   * Counts the call on every layer it draws on. Each of them has just been
   * checked with no await since, so no other call can have come between.
   */
  private take(call: Call, now: number): Admission {
    for (const counter of call.counters) {
      counter.take(now, call.cost);
    }

    let released = false;

    return {
      admitted: true,
      release: () => {
        if (released) {
          return;
        }

        released = true;

        for (const counter of call.counters) {
          counter.release();
        }

        this.pump(performance.now());
      },
    };
  }

  /** Sets the timer for the next moment a waiting call's answer can change by the clock alone. */
  private setTimer(now: number): void {
    clearTimeout(this.timer);
    this.timer = undefined;

    if (this.waiting.length === 0) {
      return;
    }

    const wakeAt = this.waiting.reduce((soonest, call) => {
      const readyAt = windowsReadyAt(call, now);

      // Its windows have room already when it waits for a slot, or behind another call.
      return Math.min(soonest, readyAt > now ? readyAt : call.giveUpAt);
    }, Infinity);

    // A timer drops the fraction of a millisecond, so a raw delay would wake
    // early. One that still finds nothing ready is set again.
    this.timer = setTimeout(() => this.pump(performance.now()), Math.min(Math.ceil(wakeAt - now), LONGEST_TIMER_MS));
  }

  private dropIdleAccounts(now: number): void {
    const waitedOn = new Set(this.waiting.flatMap(({ counters }) => counters));

    for (const layer of this.layers) {
      layer.dropIdle(now, waitedOn);
    }
  }

  private layersOn(route: string): Layer[] {
    const layers = this.layers.filter(({ config }) => config.routes === '*' || config.routes.includes(route));

    if (layers.length === 0) {
      throw new RangeError(`No layer serves the route '${route}'`);
    }

    return layers;
  }

  /**
   * The layers a signal is about: the one it names, or else those its route
   * draws on. A 429 may block them all, since too wide a block is short and
   * safe. A number has to name its layer when there are several: one
   * account's, applied to a layer every account shares, would hold all of them
   * back for good (#1006).
   */
  private layersReached(request: BudgetRequest, signal: UpstreamSignal): Layer[] {
    const drawnOn = this.layersOn(request.route);

    if (signal.layer !== undefined) {
      const named = drawnOn.find(({ config }) => config.name === signal.layer);

      if (!named) {
        throw new RangeError(`The route '${request.route}' draws on no layer named '${signal.layer}'`);
      }

      return [named];
    }

    if (signal.kind !== 'throttled' && drawnOn.length > 1) {
      throw new RangeError(
        `A '${signal.kind}' signal must name its layer: the route '${request.route}' draws on ${drawnOn.length}`,
      );
    }

    return drawnOn;
  }
}

/**
 * A budget for one upstream, kept in this process (#1006). The DataGateway
 * admits each upstream call through it before sending the call, and tells it
 * what the upstream answers about its limits.
 *
 * Throws a RangeError for a configuration no upstream could have.
 */
export function createUpstreamBudget(config: BudgetConfig): UpstreamBudget {
  assertConfig(config);

  return new LayeredBudget(config);
}

const fits = ({ cost, trafficClass }: Call, counter: Counter, now: number): boolean =>
  counter.hasSlot(trafficClass) && counter.windowsReadyAt(now, cost, trafficClass) <= now;

/**
 * When every window the call draws on has room for it. Whether it then goes
 * depends on slots and on the calls ahead of it.
 */
const windowsReadyAt = ({ cost, counters, trafficClass }: Call, now: number): number =>
  Math.max(...counters.map((counter) => counter.windowsReadyAt(now, cost, trafficClass)));

/** The answer to a call that can't go: the layer that is ready last, and how long that takes. */
function refusal(call: Call, now: number, held: ReadonlySet<Counter>): Admission {
  const waits = call.counters.map((counter) => ({
    layer: counter.layer.name,
    wait: waitOn(call, counter, now, held.has(counter)),
  }));
  const longest = waits.reduce((last, next) => (next.wait > last.wait ? next : last));

  return { admitted: false, layer: longest.layer, retryAfterMs: Math.max(1, Math.ceil(longest.wait)) };
}

/**
 * How long until the counter has room for the call. Its windows say exactly,
 * unless the call lacks a slot, another call waits ahead of it, or a learned
 * limit rules its cost out. Then it is at least the shortest window.
 */
function waitOn({ cost, trafficClass }: Call, counter: Counter, now: number, isHeld: boolean): number {
  const canFit = counter.windowsReadyAt(now, cost, trafficClass) < Infinity;
  const isExact = canFit && !isHeld && counter.hasSlot(trafficClass);

  // A single call always fits in the end, so its time still counts a 429's block.
  const wait = counter.windowsReadyAt(now, canFit ? cost : 1, trafficClass) - now;

  return isExact ? wait : Math.max(wait, counter.shortestSpanMs);
}

/**
 * A signal with the upstream's numbers made safe to count with, or undefined
 * when it says nothing usable. They come from outside, so a bad one is never
 * an error: a wait that isn't a positive time was not given, and a fraction of
 * a call is none (#1006).
 */
function usableSignal(signal: UpstreamSignal): UpstreamSignal | undefined {
  switch (signal.kind) {
    case 'limit':
      return Number.isFinite(signal.max) && usableMs(signal.periodMs) !== undefined
        ? { ...signal, max: Math.max(1, Math.floor(signal.max)) }
        : undefined;

    case 'remaining':
      return Number.isFinite(signal.remaining)
        ? {
            ...signal,
            remaining: Math.max(0, Math.floor(signal.remaining)),
            resetAfterMs: usableMs(signal.resetAfterMs),
          }
        : undefined;

    case 'throttled':
      return { ...signal, retryAfterMs: usableMs(signal.retryAfterMs) };
  }
}

const usableMs = (ms: number | undefined): number | undefined =>
  ms !== undefined && Number.isFinite(ms) && ms > 0 ? ms : undefined;

function assertConfig({ deadlineMarginMs = 0, layers, maxLiveWaitMs }: BudgetConfig): void {
  if (layers.length === 0) {
    throw new RangeError('A budget needs at least one layer');
  }

  assertWait('maxLiveWaitMs', maxLiveWaitMs);
  assertWait('deadlineMarginMs', deadlineMarginMs);

  const names = new Set<string>();

  for (const { inFlight, name, windows } of layers) {
    if (names.has(name)) {
      throw new RangeError(`Two layers are named '${name}'`);
    }

    names.add(name);

    if (windows.length === 0) {
      throw new RangeError(`Layer '${name}' has no windows`);
    }

    for (const window of windows) {
      assertWhole(`Layer '${name}': a window's periodMs`, window.periodMs, 1);
      assertWait(`Layer '${name}': a window's marginMs`, window.marginMs ?? 0);
      assertRoom(`Layer '${name}': a window's`, window);
    }

    if (inFlight) {
      assertRoom(`Layer '${name}': inFlight's`, inFlight);
    }
  }
}

/** A reserve must leave background calls at least one place, or they could never go out. */
function assertRoom(what: string, { liveReserve, max }: { liveReserve: number; max: number }): void {
  assertWhole(`${what} max`, max, 1);
  assertWhole(`${what} liveReserve`, liveReserve, 0, max - 1);
}

function assertWhole(what: string, value: number, least: number, most = Infinity): void {
  if (!Number.isInteger(value) || value < least || value > most) {
    const range = most === Infinity ? `of ${least} or more` : `from ${least} to ${most}`;

    throw new RangeError(`${what} must be a whole number ${range}, got ${value}`);
  }
}

function assertWait(what: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${what} must be 0 or more milliseconds, got ${value}`);
  }
}

/**
 * Refuses a cost no configured window could ever hold, since an answer with a
 * wait would have the caller asking without end. One that only a learned limit
 * rules out is throttled instead: that isn't the DataGateway's failure, and
 * the limit may lift (#1006).
 */
function assertCost(cost: number, trafficClass: TrafficClass, layers: readonly Layer[]): void {
  assertWhole("A call's cost", cost, 1);

  for (const { config } of layers) {
    for (const { liveReserve, max, periodMs } of config.windows) {
      const most = trafficClass === 'live' ? max : max - liveReserve;

      if (cost > most) {
        throw new RangeError(
          `A ${trafficClass} call of cost ${cost} never fits layer '${config.name}', which allows ${most} per ${periodMs} ms`,
        );
      }
    }
  }
}

/** NaN is no time at all: a call that had it for a deadline would never give up. */
function assertDeadline(deadline: number): void {
  if (Number.isNaN(deadline)) {
    throw new RangeError("A call's deadline must be a time in milliseconds, got NaN");
  }
}
