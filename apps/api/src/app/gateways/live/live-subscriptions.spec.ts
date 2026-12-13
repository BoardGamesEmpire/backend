import { LiveEvents, liveTopicRoom } from '@bge/live';
import type { Event, Socket } from 'socket.io';
import { liveFrameArrivalOf, LiveFrameOrder } from './live-frame-order';
import { LiveSubscriptions } from './live-subscriptions';

/** A socket carrying only what `LiveSubscriptions` reads: the user it belongs to and its rooms. */
const fakeSocket = (userId: string, rooms: readonly string[] = []): Socket =>
  ({ data: { userId }, rooms: new Set(rooms) }) as unknown as Socket;

/** Every live topic in these specs is a note's, so a user-only target's type filter keeps only those. */
const isNoteTopic = (topic: string): boolean => topic.startsWith('note:');

/** Numbers a subscribe frame as it reaches the server, as the gateway's frame order does, and answers its arrival number. */
const arriveFrame = (): number => {
  let middleware: (frame: Event, next: () => void) => void = () => undefined;
  const socket = {
    use: (fn: typeof middleware) => {
      middleware = fn;
    },
  } as unknown as Socket;
  new LiveFrameOrder().watch(socket);

  const body = { topic: 'note:a' };
  middleware([LiveEvents.Subscribe, body], () => undefined);

  const arrival = liveFrameArrivalOf(body);
  if (arrival === undefined) {
    throw new Error('The subscribe frame was not numbered');
  }

  return arrival;
};

describe('LiveSubscriptions (#1534)', () => {
  let subscriptions: LiveSubscriptions;

  beforeEach(() => {
    subscriptions = new LiveSubscriptions();
  });

  it('marks an in-flight subscribe stale for a target naming its live topic (#1534)', () => {
    const subscribe = subscriptions.beginSubscribe(fakeSocket('ana'), 'note:a', 'note', arriveFrame());
    const other = subscriptions.beginSubscribe(fakeSocket('ben'), 'note:b', 'note', arriveFrame());

    subscriptions.markStale({ topic: 'note:a' }, isNoteTopic, 'note');

    expect(subscribe.stale).toBe(true);
    expect(other.stale).toBe(false);
  });

  it('marks it for a target naming its user and live topic, and not for another user (#1534)', () => {
    const ana = subscriptions.beginSubscribe(fakeSocket('ana'), 'note:a', 'note', arriveFrame());
    const ben = subscriptions.beginSubscribe(fakeSocket('ben'), 'note:a', 'note', arriveFrame());

    subscriptions.markStale({ topic: 'note:a', userId: 'ana' }, isNoteTopic, 'note');

    expect(ana.stale).toBe(true);
    expect(ben.stale).toBe(false);
  });

  it("marks a user-only target's in-flight subscribes only on live topics of that type (#1534)", () => {
    const socket = fakeSocket('ana');
    const note = subscriptions.beginSubscribe(socket, 'note:a', 'note', arriveFrame());
    const chat = subscriptions.beginSubscribe(socket, 'event-chat:e1', 'event-chat', arriveFrame());
    const otherUser = subscriptions.beginSubscribe(fakeSocket('ben'), 'note:b', 'note', arriveFrame());

    subscriptions.markStale({ userId: 'ana' }, isNoteTopic, 'note');

    expect(note.stale).toBe(true);
    expect(chat.stale).toBe(false);
    expect(otherUser.stale).toBe(false);
  });

  // A target with neither field names no one; the re-check drops it with a
  // log before it gets here, and marking every subscribe for it would make
  // a malformed target force fresh checks on every subscriber (#1534).
  it('marks nothing for a target that names neither a live topic nor a user (#1534)', () => {
    const subscribe = subscriptions.beginSubscribe(fakeSocket('ana'), 'note:a', 'note', arriveFrame());

    subscriptions.markStale({}, isNoteTopic, 'note');

    expect(subscribe.stale).toBe(false);
  });

  // In-flight subscribes are held only while in flight, so nothing grows with
  // the live topics or users a long-lived api process has seen (#1534).
  it('forgets an in-flight subscribe once it ends (#1534)', () => {
    const socket = fakeSocket('ana');
    const first = subscriptions.beginSubscribe(socket, 'note:a', 'note', arriveFrame());
    const second = subscriptions.beginSubscribe(socket, 'note:b', 'note', arriveFrame());

    subscriptions.endSubscribe(socket, first);
    subscriptions.markStale({ topic: 'note:a' }, isNoteTopic, 'note');

    expect(first.stale).toBe(false);
    expect(subscriptions.inFlightCount()).toBe(1);

    subscriptions.endSubscribe(socket, second);
    subscriptions.endSubscribe(socket, second);

    expect(subscriptions.inFlightCount()).toBe(0);
  });

  // The frame's abilities were primed from the cached graph when it arrived.
  // A re-check that began after that found the socket neither in the room nor
  // in flight, so the subscribe must not trust the primed ability (#1534).
  it('starts an in-flight subscribe stale when a re-check of its type began after its frame arrived (#1534)', () => {
    const arrival = arriveFrame();
    subscriptions.markStale({ topic: 'note:other' }, isNoteTopic, 'note');

    const subscribe = subscriptions.beginSubscribe(fakeSocket('ana'), 'note:a', 'note', arrival);

    expect(subscribe.stale).toBe(true);
  });

  it('starts it fresh when the re-check began before its frame arrived (#1534)', () => {
    subscriptions.markStale({ topic: 'note:other' }, isNoteTopic, 'note');
    const arrival = arriveFrame();

    const subscribe = subscriptions.beginSubscribe(fakeSocket('ana'), 'note:a', 'note', arrival);

    expect(subscribe.stale).toBe(false);
  });

  it('starts it fresh when only a re-check of another live topic type began after its frame arrived (#1534)', () => {
    const arrival = arriveFrame();
    subscriptions.markStale({ topic: 'note:other' }, isNoteTopic, 'note');

    const subscribe = subscriptions.beginSubscribe(fakeSocket('ana'), 'event-chat:e1', 'event-chat', arrival);

    expect(subscribe.stale).toBe(false);
  });

  it('reports a state change once, then not for the same state (#1534)', () => {
    const socket = fakeSocket('ana');
    subscriptions.joined(socket, 'note:a', { body: 'hi' });

    expect(subscriptions.takeStateChange(socket, 'note:a', { body: 'hi' })).toBe(false);
    expect(subscriptions.takeStateChange(socket, 'note:a', { body: 'hello' })).toBe(true);
    expect(subscriptions.takeStateChange(socket, 'note:a', { body: 'hello' })).toBe(false);
  });

  it('refuses an older re-check once a newer one began (#1534)', () => {
    const socket = fakeSocket('ana');
    subscriptions.joined(socket, 'note:a', null);

    const older = subscriptions.beginRecheck(socket, 'note:a');
    const newer = subscriptions.beginRecheck(socket, 'note:a');

    expect(subscriptions.mayAct(socket, 'note:a', older)).toBe(false);
    expect(subscriptions.mayAct(socket, 'note:a', newer)).toBe(true);
  });

  // An older revoke must never undo a newer re-subscribe's join (#1534).
  it('refuses a re-check after a join that came later than its ticket (#1534)', () => {
    const socket = fakeSocket('ana');
    subscriptions.joined(socket, 'note:a', null);
    const ticket = subscriptions.beginRecheck(socket, 'note:a');

    subscriptions.joined(socket, 'note:a', null);

    expect(subscriptions.mayAct(socket, 'note:a', ticket)).toBe(false);
  });

  // An unsubscribe during a re-check must not then receive a frame about the
  // live topic it left (#1534).
  it('refuses a re-check once the live topic is forgotten (#1534)', () => {
    const socket = fakeSocket('ana');
    subscriptions.joined(socket, 'note:a', null);
    const ticket = subscriptions.beginRecheck(socket, 'note:a');

    subscriptions.forget(socket, 'note:a');

    expect(subscriptions.mayAct(socket, 'note:a', ticket)).toBe(false);
  });

  // A re-check begun before an unsubscribe must not act on the same live topic
  // joined again afterwards: the new join is a new subscription (#1534).
  it('refuses an old re-check after the live topic was left and joined again (#1534)', () => {
    const socket = fakeSocket('ana');
    subscriptions.joined(socket, 'note:a', null);
    const ticket = subscriptions.beginRecheck(socket, 'note:a');

    subscriptions.forget(socket, 'note:a');
    subscriptions.joined(socket, 'note:a', null);

    expect(subscriptions.mayAct(socket, 'note:a', ticket)).toBe(false);
  });

  it("measures state changes from the latest join's state (#1534)", () => {
    const socket = fakeSocket('ana');
    subscriptions.joined(socket, 'note:a', { body: 'A' });
    expect(subscriptions.takeStateChange(socket, 'note:a', { body: 'B' })).toBe(true);

    subscriptions.joined(socket, 'note:a', { body: 'A' });

    expect(subscriptions.takeStateChange(socket, 'note:a', { body: 'A' })).toBe(false);
  });

  it('forgets the state last sent when the live topic is left (#1534)', () => {
    const socket = fakeSocket('ana');
    subscriptions.joined(socket, 'note:a', { body: 'A' });

    subscriptions.forget(socket, 'note:a');
    expect(subscriptions.heldTopicCount(socket)).toBe(0);
    subscriptions.joined(socket, 'note:a', { body: 'B' });

    expect(subscriptions.takeStateChange(socket, 'note:a', { body: 'A' })).toBe(true);
  });

  // A type may answer with an object it keeps and later changes in place.
  // What was sent is a copy, so the change still counts (#1534).
  it.each<[string, (socket: Socket, state: { body: string }) => void]>([
    ['joined with', (socket, state) => subscriptions.joined(socket, 'note:a', state)],
    [
      'sent as a change',
      (socket, state) => {
        subscriptions.joined(socket, 'note:a', { body: 'earlier' });
        subscriptions.takeStateChange(socket, 'note:a', state);
      },
    ],
  ])('counts a state %s and then changed in place as a change (#1534)', (_how, sendState) => {
    const socket = fakeSocket('ana');
    const state = { body: 'A' };
    sendState(socket, state);

    state.body = 'B';

    expect(subscriptions.takeStateChange(socket, 'note:a', state)).toBe(true);
    expect(subscriptions.takeStateChange(socket, 'note:a', state)).toBe(false);
  });

  // socket.io sends a frame's data as JSON, so a state with methods or an own
  // toJSON reaches the client. Keeping a copy of it must not refuse the
  // subscribe, nor stop its later changes (#1534).
  it('keeps a state with an own toJSON and methods, and compares it as the client receives it (#1534)', () => {
    const socket = fakeSocket('ana');
    const note = (body: string) => ({ body, shout: () => body.toUpperCase(), toJSON: () => ({ body }) });

    expect(() => subscriptions.joined(socket, 'note:a', note('A'))).not.toThrow();
    expect(subscriptions.takeStateChange(socket, 'note:a', note('A'))).toBe(false);
    expect(subscriptions.takeStateChange(socket, 'note:a', note('B'))).toBe(true);
    expect(subscriptions.takeStateChange(socket, 'note:a', { body: 'B' })).toBe(false);
  });

  it('compares binary state by its bytes (#1534)', () => {
    const socket = fakeSocket('ana');
    subscriptions.joined(socket, 'note:a', { cover: new Uint8Array([1, 2]).buffer });

    expect(subscriptions.takeStateChange(socket, 'note:a', { cover: new Uint8Array([1, 2]).buffer })).toBe(false);
    expect(subscriptions.takeStateChange(socket, 'note:a', { cover: new Uint8Array([1, 3]).buffer })).toBe(true);
  });

  // socket.io sends any view of an ArrayBuffer as binary too, only the bytes
  // the view covers. JSON would give a DataView as {} (#1534).
  it('compares a view of binary state by the bytes it covers (#1534)', () => {
    const socket = fakeSocket('ana');
    const bytes = new Uint8Array([9, 1, 2, 9]);
    subscriptions.joined(socket, 'note:a', { cover: new DataView(bytes.buffer, 1, 2) });

    expect(subscriptions.takeStateChange(socket, 'note:a', { cover: new Uint8Array([1, 2]) })).toBe(false);

    bytes[2] = 3;

    expect(subscriptions.takeStateChange(socket, 'note:a', { cover: new DataView(bytes.buffer, 1, 2) })).toBe(true);
    expect(subscriptions.takeStateChange(socket, 'note:a', { cover: new DataView(bytes.buffer, 0, 3) })).toBe(true);
  });

  // The client receives binary as an attachment and a JSON array as JSON,
  // so the two differ even with the same bytes (#1534).
  it('counts binary state that becomes a JSON array of its bytes as a change (#1534)', () => {
    const socket = fakeSocket('ana');
    subscriptions.joined(socket, 'note:a', { cover: new Uint8Array([1, 2]).buffer });

    expect(subscriptions.takeStateChange(socket, 'note:a', { cover: [1, 2] })).toBe(true);
    expect(subscriptions.takeStateChange(socket, 'note:a', { cover: new Uint8Array([1, 2]).buffer })).toBe(true);
  });

  // A state frame carries the state under `state`, so an own toJSON is
  // called with that key, and its answer for that key is what was sent (#1534).
  it('compares a state with an own toJSON by its answer for the frame key (#1534)', () => {
    const socket = fakeSocket('ana');
    const note = (body: string) => ({ toJSON: (key: string) => ({ body: key === 'state' ? body : 'fixed' }) });
    subscriptions.joined(socket, 'note:a', note('A'));

    expect(subscriptions.takeStateChange(socket, 'note:a', note('A'))).toBe(false);
    expect(subscriptions.takeStateChange(socket, 'note:a', note('B'))).toBe(true);
  });

  it('keeps an undefined state, and counts a defined one after it as a change (#1534)', () => {
    const socket = fakeSocket('ana');
    subscriptions.joined(socket, 'note:a', undefined);

    expect(subscriptions.takeStateChange(socket, 'note:a', undefined)).toBe(false);
    expect(subscriptions.takeStateChange(socket, 'note:a', { body: 'A' })).toBe(true);
  });

  // A re-check that lost the race to an unsubscribe must leave nothing behind
  // for a live topic the socket no longer follows (#1534).
  it('keeps no ticket for a live topic the socket neither joined nor is in the room of (#1534)', () => {
    const socket = fakeSocket('ana');
    const ticket = subscriptions.beginRecheck(socket, 'note:a');

    expect(subscriptions.mayAct(socket, 'note:a', ticket)).toBe(false);
    expect(subscriptions.heldTopicCount(socket)).toBe(0);
  });

  describe("the sweep's re-check, which claims its ticket only as it acts (#1537)", () => {
    it('acts when no join and no claimed re-check came after it began (#1537)', () => {
      const socket = fakeSocket('ana');
      subscriptions.joined(socket, 'note:a', null);
      subscriptions.beginRecheck(socket, 'note:a');

      const began = subscriptions.beginUnclaimedRecheck();

      expect(subscriptions.mayActUnclaimed(socket, 'note:a', began)).toBe(true);
    });

    // An older re-check's refusal must still act while the sweep waits on
    // permissions it may never manage to read (#1537).
    it('leaves an older re-check free to act until it claims its ticket (#1537)', () => {
      const socket = fakeSocket('ana');
      subscriptions.joined(socket, 'note:a', null);
      const older = subscriptions.beginRecheck(socket, 'note:a');
      const began = subscriptions.beginUnclaimedRecheck();

      expect(subscriptions.mayAct(socket, 'note:a', older)).toBe(true);

      subscriptions.claimRecheck(socket, 'note:a', began);

      expect(subscriptions.mayAct(socket, 'note:a', older)).toBe(false);
    });

    it.each<[string, (socket: Socket) => void]>([
      ['a join', (socket) => subscriptions.joined(socket, 'note:a', null)],
      ['a claimed re-check', (socket) => subscriptions.beginRecheck(socket, 'note:a')],
    ])('refuses to act after %s that came later than it began (#1537)', (_what, later) => {
      const socket = fakeSocket('ana');
      subscriptions.joined(socket, 'note:a', null);
      const began = subscriptions.beginUnclaimedRecheck();

      later(socket);

      expect(subscriptions.mayActUnclaimed(socket, 'note:a', began)).toBe(false);
    });
  });

  // Fails closed: a socket in the room is re-checked even if no join was
  // stamped for it (#1534).
  it("keeps a ticket for a socket in the live topic's room that no join stamped (#1534)", () => {
    const socket = fakeSocket('ana', [liveTopicRoom('note:a')]);
    const ticket = subscriptions.beginRecheck(socket, 'note:a');

    expect(subscriptions.mayAct(socket, 'note:a', ticket)).toBe(true);
  });
});
