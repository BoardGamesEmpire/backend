import { LiveEvents } from '@bge/live';
import type { Event, Socket } from 'socket.io';
import { latestLiveFrameArrival, liveFrameArrivalOf, LiveFrameOrder } from './live-frame-order';

/** A socket that only records the middleware `watch` installs, so a spec can hand it frames. */
function fakeSocket() {
  let middleware: (frame: Event, next: () => void) => void = () => undefined;
  const socket = {
    use: (fn: typeof middleware) => {
      middleware = fn;
    },
  } as unknown as Socket;

  /** Delivers a frame as socket.io would, and answers with its body for `liveFrameArrivalOf`. */
  const arrive = (event: string, body: unknown): unknown => {
    middleware([event, body] as Event, () => undefined);

    return body;
  };

  return { arrive, socket };
}

/** The arrival number of a body the order numbered. */
const arrivalOf = (body: unknown): number => {
  const arrival = liveFrameArrivalOf(body);
  if (arrival === undefined) {
    throw new Error(`${JSON.stringify(body)} was not numbered`);
  }

  return arrival;
};

describe('LiveFrameOrder (#1533)', () => {
  let order: LiveFrameOrder;

  beforeEach(() => {
    order = new LiveFrameOrder();
  });

  it('numbers subscribes and unsubscribes in the order they arrive, and no other frame or a body that is not an object (#1533)', () => {
    const { arrive, socket } = fakeSocket();
    order.watch(socket);

    const first = arrive(LiveEvents.Subscribe, { topic: 'note:a' });
    const second = arrive(LiveEvents.Unsubscribe, { topic: 'note:a' });

    expect(arrivalOf(second)).toBeGreaterThan(arrivalOf(first));
    expect(liveFrameArrivalOf(arrive('search', { query: 'catan' }))).toBeUndefined();
    expect(liveFrameArrivalOf(arrive(LiveEvents.Subscribe, null))).toBeUndefined();
  });

  it('refuses a turn to a frame sent before one already handled about the same live topic (#1533)', () => {
    const { arrive, socket } = fakeSocket();
    order.watch(socket);
    const older = arrivalOf(arrive(LiveEvents.Subscribe, { topic: 'note:a' }));
    const later = arrivalOf(arrive(LiveEvents.Unsubscribe, { topic: 'note:a' }));

    expect(order.takeTurn(socket, 'note:a', later)).toBe(true);
    order.release(socket, later);

    expect(order.takeTurn(socket, 'note:a', older)).toBe(false);
    expect(order.isLatest(socket, 'note:a', later)).toBe(true);
  });

  // Each valid frame records a live topic, and the throttle bounds only how
  // many per window, so a long-lived socket would otherwise hold every live
  // topic it ever named (#1533).
  it('holds no live topic once every frame is done, however many it named (#1533)', () => {
    const { arrive, socket } = fakeSocket();
    order.watch(socket);

    for (let n = 0; n < 1_000; n++) {
      const arrival = arrivalOf(arrive(LiveEvents.Unsubscribe, { topic: `note:${n}` }));
      order.takeTurn(socket, `note:${n}`, arrival);
      order.release(socket, arrival);
    }

    expect(order.heldTopicCount(socket)).toBe(0);
  });

  it('keeps a later frame about a live topic while a frame sent before it is still in flight, then lets it go (#1533)', () => {
    const { arrive, socket } = fakeSocket();
    order.watch(socket);
    const heldBody = arrive(LiveEvents.Subscribe, { topic: 'note:a' });
    const later = arrivalOf(arrive(LiveEvents.Unsubscribe, { topic: 'note:a' }));
    order.takeTurn(socket, 'note:a', later);
    order.release(socket, later);

    expect(order.heldTopicCount(socket)).toBe(1);
    expect(order.takeTurn(socket, 'note:a', arrivalOf(heldBody))).toBe(false);

    // A frame refused before its handler is ended by its body.
    order.releaseBody(socket, heldBody);

    expect(order.heldTopicCount(socket)).toBe(0);
  });

  it('keeps a frame still in flight as the latest when a frame sent before it ends (#1533)', () => {
    const { arrive, socket } = fakeSocket();
    order.watch(socket);
    const older = arrivalOf(arrive(LiveEvents.Unsubscribe, { topic: 'note:a' }));
    const inFlight = arrivalOf(arrive(LiveEvents.Subscribe, { topic: 'note:b' }));
    order.takeTurn(socket, 'note:a', older);
    order.takeTurn(socket, 'note:b', inFlight);

    order.release(socket, older);

    expect(order.isLatest(socket, 'note:a', older)).toBe(false);
    expect(order.isLatest(socket, 'note:b', inFlight)).toBe(true);
  });

  // Spreading the set into Math.min passes each number as an argument, which
  // overflows the call stack once enough frames are in flight (#1965).
  it('ends a frame while 200,000 frames are in flight (#1965)', () => {
    const { arrive, socket } = fakeSocket();
    order.watch(socket);
    const arrivals = Array.from({ length: 200_000 }, () =>
      arrivalOf(arrive(LiveEvents.Subscribe, { topic: 'note:a' })),
    );

    expect(() => order.release(socket, arrivals[0])).not.toThrow();
  });

  // Nest hands a handler the arguments as an array once there are two, so a
  // number keyed on the first could never be ended by its body (#1965).
  it('numbers a frame only when it carries one argument, with or without an ack (#1965)', () => {
    let middleware: (frame: Event, next: () => void) => void = () => undefined;
    order.watch({ use: (fn: typeof middleware) => (middleware = fn) } as unknown as Socket);
    const single = { topic: 'note:a' };
    const acked = { topic: 'note:b' };
    const first = { topic: 'note:c' };

    middleware([LiveEvents.Subscribe, single] as Event, () => undefined);
    middleware([LiveEvents.Subscribe, acked, () => undefined] as Event, () => undefined);
    middleware([LiveEvents.Subscribe, first, {}] as Event, () => undefined);

    expect(liveFrameArrivalOf(single)).toBeDefined();
    expect(liveFrameArrivalOf(acked)).toBeDefined();
    expect(liveFrameArrivalOf(first)).toBeUndefined();
  });

  it('ignores ending a frame twice, and a body it never numbered (#1533)', () => {
    const { arrive, socket } = fakeSocket();
    order.watch(socket);
    const held = arrivalOf(arrive(LiveEvents.Subscribe, { topic: 'note:a' }));
    const later = arrivalOf(arrive(LiveEvents.Subscribe, { topic: 'note:b' }));
    order.takeTurn(socket, 'note:b', later);

    order.release(socket, held);
    order.release(socket, held);
    order.releaseBody(socket, null);
    order.releaseBody(socket, { topic: 'note:b' });

    expect(order.isLatest(socket, 'note:b', later)).toBe(true);
  });

  // A re-check records this when it begins, so a subscribe whose frame arrived
  // at or before it knows its primed ability may predate the re-check (#1534).
  it('answers the arrival number given last, across every socket (#1534)', () => {
    const first = fakeSocket();
    const second = fakeSocket();
    order.watch(first.socket);
    order.watch(second.socket);

    first.arrive(LiveEvents.Subscribe, { topic: 'note:a' });
    const latest = arrivalOf(second.arrive(LiveEvents.Unsubscribe, { topic: 'note:b' }));
    first.arrive('search', { query: 'catan' });

    expect(latestLiveFrameArrival()).toBe(latest);
  });
});
