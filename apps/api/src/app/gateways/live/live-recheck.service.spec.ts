import { WsActorScope } from '@bge/actor-context-transport';
import { databaseUnreachable } from '@bge/database/testing';
import { CodedHttpException, t } from '@bge/i18n';
import type {
  LiveAuthorization,
  LiveRecheckTarget,
  LiveSubscriber,
  LiveTopicAffectedBy,
  LiveTopicType,
} from '@bge/live';
import { LiveEvents, liveTopicRoom, RegisterLiveTopicType, userRoom } from '@bge/live';
import { AbilityService } from '@bge/permissions';
import type { BaseClientData } from '@bge/shared';
import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import type { Namespace, Socket } from 'socket.io';
import { latestLiveFrameArrival } from './live-frame-order';
import {
  LIVE_GRAPH_READ_BATCH_SIZE,
  LIVE_RECHECK_CONCURRENCY,
  LIVE_RECHECK_DEADLINE_MS,
  LiveRecheck,
} from './live-recheck.service';
import { LiveSubscriptions } from './live-subscriptions';
import { LiveTopicRegistry } from './live-topic.registry';

/** The domain event both spec types say may change who can follow their live topics. */
const THING_CHANGED = 'thing.changed';

interface ThingParams {
  readonly id: string;
}

interface ThingState {
  readonly seen: number;
}

const ALLOWED: LiveAuthorization<ThingState> = { allowed: true, state: { seen: 1 } };

/**
 * A live topic type whose answers a spec sets: what `targets` gives for the
 * domain event, and what `authorize` answers.
 */
abstract class ThingTopicType implements LiveTopicType<ThingParams, ThingState> {
  readonly affectedBy: readonly LiveTopicAffectedBy[] = [
    { event: THING_CHANGED, targets: (payload) => this.targets(payload) },
  ];

  readonly authorize = jest.fn<
    Promise<LiveAuthorization<ThingState>>,
    [subscriber: LiveSubscriber, params: ThingParams]
  >(async () => ALLOWED);

  abstract readonly name: string;

  /** What the type says the domain event affects. A spec may make it throw, or answer with garbage. */
  targets: (payload: unknown) => readonly LiveRecheckTarget[] = () => [];

  parse(topic: string): ThingParams | null {
    const [name, id] = topic.split(':');

    return name === this.name && id ? { id } : null;
  }
}

@Injectable()
@RegisterLiveTopicType()
class LetterTopicType extends ThingTopicType {
  readonly name = 'letter';
}

@Injectable()
@RegisterLiveTopicType()
class ParcelTopicType extends ThingTopicType {
  readonly name = 'parcel';
}

interface FakeSocket {
  readonly emit: jest.Mock;
  readonly leave: jest.Mock;
  readonly socket: Socket;
}

/** A connected socket of `userId` that follows `topics`, as far as a re-check reads one. */
const socketOf = (id: string, userId: string, topics: readonly string[], actor: unknown = { kind: 'user', userId }) => {
  const rooms = new Set([id, userRoom(userId), ...topics.map(liveTopicRoom)]);
  const emit = jest.fn();
  // As socket.io's `leave`: out of the room at once, with a promise only for an adapter that needs one.
  const leave = jest.fn<Promise<void> | void, [room: string]>((room) => {
    rooms.delete(room);
  });

  const data = { actor, correlationId: `c-${id}`, locale: 'en', sessionId: `s-${id}`, userId } as BaseClientData;
  const socket = { connected: true, data, emit, id, leave, rooms } as unknown as Socket;

  return { emit, leave, socket } satisfies FakeSocket;
};

/** A namespace holding `sockets`, whose rooms are read from the sockets as the adapter would hold them. */
const namespaceOf = (sockets: readonly FakeSocket[], ghosts: Readonly<Record<string, string[]>> = {}): Namespace =>
  ({
    adapter: {
      get rooms(): Map<string, Set<string>> {
        const rooms = new Map<string, Set<string>>(Object.entries(ghosts).map(([room, ids]) => [room, new Set(ids)]));
        for (const { socket } of sockets) {
          for (const room of socket.rooms) {
            rooms.set(room, (rooms.get(room) ?? new Set()).add(socket.id));
          }
        }

        return rooms;
      },
    },
    // What a re-check uses to hear from, and tell, the other api processes, which these specs leave out (#1534).
    on: jest.fn(),
    serverSideEmit: jest.fn(),
    sockets: new Map(sockets.map(({ socket }) => [socket.id, socket])),
  }) as unknown as Namespace;

/**
 * `LiveRecheck` against the real registry and emitter, with two live topic
 * types and sockets a spec makes up (#1534): what a live topic type's
 * `targets` may throw or return, whom a target reaches, how a verdict becomes
 * a frame, and how subscribers' permissions are read.
 */
describe('LiveRecheck (#1534)', () => {
  let module: TestingModule;
  let emitter: EventEmitter2;
  let letter: LetterTopicType;
  let parcel: ParcelTopicType;
  let recheck: LiveRecheck;
  let started: jest.SpyInstance<Promise<void>, Parameters<LiveRecheck['recheck']>>;
  let subscriptions: LiveSubscriptions;

  const abilities = {
    loadFreshUserAbilities: jest.fn(),
    primeCurrentUser: jest.fn(),
  };

  beforeEach(async () => {
    abilities.loadFreshUserAbilities.mockImplementation(
      async (userIds: readonly string[]) => new Map(userIds.map((userId) => [userId, { abilityOf: userId }])),
    );
    abilities.primeCurrentUser.mockImplementation(() => undefined);

    module = await Test.createTestingModule({
      imports: [DiscoveryModule, EventEmitterModule.forRoot()],
      providers: [
        LiveRecheck,
        LiveSubscriptions,
        LiveTopicRegistry,
        LetterTopicType,
        ParcelTopicType,
        { provide: AbilityService, useValue: abilities },
        { provide: WsActorScope, useValue: { run: <T>(_client: Socket, fn: () => T): T => fn() } },
      ],
    }).compile();
    await module.init();

    emitter = module.get(EventEmitter2);
    letter = module.get(LetterTopicType);
    parcel = module.get(ParcelTopicType);
    recheck = module.get(LiveRecheck);
    started = jest.spyOn(recheck, 'recheck');
    subscriptions = module.get(LiveSubscriptions);
  });

  afterEach(async () => {
    await module.close();
    jest.resetAllMocks();
    jest.restoreAllMocks();
  });

  /** Resolves once every re-check started so far has finished. */
  const rechecksDone = async (): Promise<void> => {
    await Promise.all(started.mock.results.map(({ value }) => value));
  };

  /** Emits the domain event and resolves once every re-check it started has finished. */
  const thingChanged = async (payload: unknown = {}): Promise<void> => {
    emitter.emit(THING_CHANGED, payload);

    await rechecksDone();
  };

  /** The users a type's `authorize` was asked about, in order. */
  const askedOf = (type: ThingTopicType): string[] => type.authorize.mock.calls.map(([{ userId }]) => userId);

  describe("what a live topic type's targets may do (#1534)", () => {
    it("the request that emitted is unaffected when a type's targets throws, and other types still re-check (#1534)", async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const reader = socketOf('s1', 'reader', ['letter:1', 'parcel:1']);
      recheck.attach(namespaceOf([reader]));
      letter.targets = () => {
        throw new Error('no such field');
      };

      parcel.targets = () => [{ topic: 'parcel:1' }];
      parcel.authorize.mockResolvedValueOnce({ allowed: false, refusal: 'not-found' });

      // The service that announced the change gets its `emit` back, as if nobody listened.
      expect(() => emitter.emit(THING_CHANGED, {})).not.toThrow();
      await rechecksDone();

      expect(letter.authorize).not.toHaveBeenCalled();
      expect(reader.emit.mock.calls).toEqual([
        [LiveEvents.Revoked, { topic: 'parcel:1', code: 'LIVE_TOPIC_NOT_FOUND' }],
      ]);
      // Logged naming the type and the domain event, with the stack, in the form nestjs-pino keeps.
      expect(errors.mock.calls).toEqual([
        [
          expect.stringMatching(/"letter".*"thing\.changed".*: no such field$/),
          expect.stringMatching(/^Error: no such field\n\s+at /),
        ],
      ]);
    });

    it.each<[string, unknown]>([
      ['something that is not a list', { topic: 'letter:1' }],
      ['nothing at all', undefined],
    ])('re-checks nobody for a type whose targets returns %s, and says so (#1534)', async (_what, returned) => {
      const warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const reader = socketOf('s1', 'reader', ['letter:1', 'parcel:1']);
      recheck.attach(namespaceOf([reader]));
      letter.targets = () => returned as LiveRecheckTarget[];
      parcel.targets = () => [{ topic: 'parcel:1' }];

      await thingChanged();

      expect(letter.authorize).not.toHaveBeenCalled();
      expect(askedOf(parcel)).toEqual(['reader']);
      expect(warnings.mock.calls).toEqual([[expect.stringMatching(/"letter".*"thing\.changed"/)]]);
    });

    it("the request that emitted is unaffected when a type's targets returns a list that throws as it is read (#1534)", async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const reader = socketOf('s1', 'reader', ['letter:1', 'parcel:1']);
      recheck.attach(namespaceOf([reader]));
      const unreadable: LiveRecheckTarget[] = [];
      Object.defineProperty(unreadable, 0, {
        enumerable: true,
        get(): never {
          throw new Error('no such entry');
        },
      });
      letter.targets = () => unreadable;
      parcel.targets = () => [{ topic: 'parcel:1' }];

      expect(() => emitter.emit(THING_CHANGED, {})).not.toThrow();
      await rechecksDone();

      expect(letter.authorize).not.toHaveBeenCalled();
      expect(askedOf(parcel)).toEqual(['reader']);
      expect(errors.mock.calls).toEqual([
        [expect.stringMatching(/"letter".*"thing\.changed".*: no such entry$/), expect.stringMatching(/\n\s+at /)],
      ]);
    });

    it('drops the targets that name neither a live topic nor a user, and re-checks the rest (#1534)', async () => {
      const warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const [reader, other] = [socketOf('s1', 'reader', ['letter:1']), socketOf('s2', 'other', ['letter:2'])];
      recheck.attach(namespaceOf([reader, other]));
      letter.targets = () =>
        [{}, null, 'letter:2', { topic: 42 }, { userId: ['other'] }, { topic: 'letter:1' }] as LiveRecheckTarget[];

      await thingChanged();

      expect(askedOf(letter)).toEqual(['reader']);
      expect(warnings.mock.calls).toEqual([[expect.stringMatching(/"letter".*"thing\.changed".*5 of 6/)]]);
    });

    it('the request that emitted is unaffected, and the failure is logged, should a re-check ever reject (#1534)', async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      letter.targets = () => [{ topic: 'letter:1' }];
      // A re-check catches every failure it can foresee. This stands in for one it can't.
      started.mockRejectedValueOnce(new Error('a bug in the re-check'));

      expect(() => emitter.emit(THING_CHANGED, {})).not.toThrow();
      await new Promise((resolve) => setImmediate(resolve));

      // Logged, so it never becomes an unhandled rejection, which would end the process.
      expect(errors.mock.calls).toEqual([
        [
          expect.stringMatching(/"letter".*: a bug in the re-check$/),
          expect.stringMatching(/^Error: a bug in the re-check\n\s+at /),
        ],
      ]);
    });

    it('listens once for a domain event, however many types name it (#1534)', () => {
      expect(emitter.listenerCount(THING_CHANGED)).toBe(1);
    });
  });

  describe('whom a target reaches (#1534)', () => {
    it('keeps a user-only target to the live topics of the type whose domain event it is (#1534)', async () => {
      const reader = socketOf('s1', 'reader', ['letter:1', 'letter:2', 'parcel:1']);
      recheck.attach(namespaceOf([reader]));
      letter.targets = () => [{ userId: 'reader' }];

      await thingChanged();

      expect(letter.authorize.mock.calls.map(([, params]) => params)).toEqual([{ id: '1' }, { id: '2' }]);
      expect(parcel.authorize).not.toHaveBeenCalled();
    });

    it("drops a target whose live topic is not of the type, and re-checks the type's own (#1534)", async () => {
      const warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const reader = socketOf('s1', 'reader', ['letter:1', 'parcel:1']);
      recheck.attach(namespaceOf([reader]));
      const subscribe = subscriptions.beginSubscribe(reader.socket, 'parcel:2', 'parcel', latestLiveFrameArrival() + 1);
      parcel.authorize.mockResolvedValue({ allowed: false, refusal: 'not-found' });

      await recheck.recheck(letter, [
        { topic: 'parcel:1' },
        { topic: 'parcel:2' },
        { topic: 'unknown:1' },
        { topic: 'letter:1' },
      ]);

      // The letter type's domain event can't revoke a parcel, nor mark a parcel subscribe.
      expect(parcel.authorize).not.toHaveBeenCalled();
      expect(reader.leave).not.toHaveBeenCalled();
      expect(subscribe.stale).toBe(false);
      expect(askedOf(letter)).toEqual(['reader']);
      expect(warnings.mock.calls).toEqual([[expect.stringMatching(/"letter".* 3 of 4 targets/)]]);
    });

    it("reaches only the named user's sockets on a live topic, for a target naming both (#1534)", async () => {
      const [reader, elsewhere, other] = [
        socketOf('s1', 'reader', ['letter:1']),
        socketOf('s2', 'reader', ['letter:2']),
        socketOf('s3', 'other', ['letter:1']),
      ];
      recheck.attach(namespaceOf([reader, elsewhere, other]));

      await recheck.recheck(letter, [{ topic: 'letter:1', userId: 'reader' }]);

      expect(letter.authorize.mock.calls.map(([{ userId }, params]) => [userId, params])).toEqual([
        ['reader', { id: '1' }],
      ]);
    });

    it('re-checks a socket once for a live topic several targets name (#1534)', async () => {
      const reader = socketOf('s1', 'reader', ['letter:1']);
      recheck.attach(namespaceOf([reader]));

      await recheck.recheck(letter, [
        { topic: 'letter:1' },
        { topic: 'letter:1', userId: 'reader' },
        { userId: 'reader' },
      ]);

      expect(askedOf(letter)).toEqual(['reader']);
    });

    it('passes over a socket id the namespace no longer holds (#1534)', async () => {
      const reader = socketOf('s1', 'reader', ['letter:1']);
      recheck.attach(namespaceOf([reader], { [liveTopicRoom('letter:1')]: ['gone'], [userRoom('reader')]: ['gone'] }));

      await recheck.recheck(letter, [{ topic: 'letter:1' }, { userId: 'reader' }]);

      expect(askedOf(letter)).toEqual(['reader']);
    });

    it('re-checks nobody, and reports no failure, before the live namespace is attached (#1534)', async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      await expect(recheck.recheck(letter, [{ topic: 'letter:1' }, { userId: 'reader' }])).resolves.toBeUndefined();

      expect(letter.authorize).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    });

    it('never rejects, and logs the failure, when a re-check fails where no subscriber is to blame (#1534)', async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const closedAdapter = {
        adapter: {
          get rooms(): never {
            throw new Error('the adapter is closed');
          },
        },
        on: jest.fn(),
        serverSideEmit: jest.fn(),
        sockets: new Map(),
      } as unknown as Namespace;

      // The sweep reads a socket's subscriber before anything is checked, so that read failing blames nobody.
      const brokenSocket = {
        get data(): never {
          throw new Error('the socket is broken');
        },
      } as unknown as Socket;
      recheck.attach(closedAdapter);

      await expect(recheck.recheck(letter, [{ topic: 'letter:1' }])).resolves.toBeUndefined();
      await expect(
        recheck.recheckSubscriptions([{ client: brokenSocket, topic: 'letter:1' }]),
      ).resolves.toBeUndefined();

      expect(errors.mock.calls).toEqual([
        [expect.stringMatching(/"letter".*: the adapter is closed$/), expect.stringMatching(/\n\s+at /)],
        [expect.stringMatching(/: the socket is broken$/), expect.stringMatching(/\n\s+at /)],
      ]);
    });

    it('marks an in-flight subscribe stale before its first await (#1534)', async () => {
      const reader = socketOf('s1', 'reader', []);
      recheck.attach(namespaceOf([reader]));
      const subscribe = subscriptions.beginSubscribe(reader.socket, 'letter:1', 'letter', latestLiveFrameArrival() + 1);

      const rechecked = recheck.recheck(letter, [{ topic: 'letter:1' }]);

      // Read in the same tick: a subscribe about to join can't slip past a re-check that has begun.
      expect(subscribe.stale).toBe(true);
      await rechecked;
    });
  });

  describe('what a verdict becomes (#1534)', () => {
    const lockedOut = (): CodedHttpException =>
      new CodedHttpException(403, 'LETTER_SEALED', t('common.forbidden.action'));
    const typeDown = (): CodedHttpException =>
      new CodedHttpException(503, 'LETTER_OFFICE_CLOSED', t('common.forbidden.action'));

    it.each<[string, () => Promise<LiveAuthorization<ThingState>>, string, string]>([
      [
        'a not-found refusal',
        async () => ({ allowed: false, refusal: 'not-found' }),
        LiveEvents.Revoked,
        'LIVE_TOPIC_NOT_FOUND',
      ],
      [
        "a refusal with the type's own code",
        async () => ({ allowed: false, refusal: lockedOut() }),
        LiveEvents.Revoked,
        'LETTER_SEALED',
      ],
      [
        'a thrown refusal that carries no code',
        async () => {
          throw new ForbiddenException(t('common.forbidden.action'));
        },
        LiveEvents.Revoked,
        'LIVE_TOPIC_NOT_FOUND',
      ],
      [
        'a 5xx the type answered with',
        async () => ({ allowed: false, refusal: typeDown() }),
        LiveEvents.Unavailable,
        'LETTER_OFFICE_CLOSED',
      ],
      [
        'an unexpected error',
        async () => {
          throw new Error('a bug in the type');
        },
        LiveEvents.Unavailable,
        'LIVE_TOPIC_UNAVAILABLE',
      ],
      [
        'a database outage',
        async () => {
          throw databaseUnreachable();
        },
        LiveEvents.Unavailable,
        'DATABASE_UNAVAILABLE',
      ],
    ])('takes the socket out of the room and sends one frame for %s (#1534)', async (_verdict, answer, event, code) => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const reader = socketOf('s1', 'reader', ['letter:1']);
      recheck.attach(namespaceOf([reader]));
      letter.authorize.mockImplementationOnce(answer);

      await recheck.recheck(letter, [{ topic: 'letter:1' }]);

      expect(reader.emit.mock.calls).toEqual([[event, { topic: 'letter:1', code }]]);
      expect(reader.leave.mock.calls).toEqual([[liveTopicRoom('letter:1')]]);
      expect(subscriptions.heldTopicCount(reader.socket)).toBe(0);
    });

    it('logs a refusal quietly and a check that could not decide as an error (#1534)', async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const [refused, failed] = [socketOf('s1', 'refused', ['letter:1']), socketOf('s2', 'failed', ['letter:1'])];
      recheck.attach(namespaceOf([refused, failed]));
      letter.authorize.mockImplementation(async ({ userId }) => {
        if (userId === 'failed') {
          throw typeDown();
        }

        return { allowed: false, refusal: 'not-found' };
      });

      await recheck.recheck(letter, [{ topic: 'letter:1' }]);

      expect(errors.mock.calls).toEqual([
        [expect.stringMatching(/socketId=s2 topic=letter:1: /), expect.stringMatching(/\n\s+at /)],
      ]);
    });

    it('drops a subscriber it cannot run as, with topic:unavailable (#1534)', async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const system = socketOf('s1', 'reader', ['letter:1'], { kind: 'system', reason: 'a job' });
      recheck.attach(namespaceOf([system]));
      abilities.primeCurrentUser.mockImplementation(() => {
        throw new Error("Cannot prime user 'reader': the current actor is not that user");
      });

      await recheck.recheck(letter, [{ topic: 'letter:1' }]);

      expect(letter.authorize).not.toHaveBeenCalled();
      expect(system.emit.mock.calls).toEqual([
        [LiveEvents.Unavailable, { topic: 'letter:1', code: 'LIVE_TOPIC_UNAVAILABLE' }],
      ]);
      expect(system.leave).toHaveBeenCalledWith(liveTopicRoom('letter:1'));
      expect(errors).toHaveBeenCalledTimes(1);
    });

    it('drops a subscriber no ability was loaded for, with topic:unavailable (#1534)', async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const reader = socketOf('s1', 'reader', ['letter:1']);
      recheck.attach(namespaceOf([reader]));
      abilities.loadFreshUserAbilities.mockResolvedValueOnce(new Map());

      await recheck.recheck(letter, [{ topic: 'letter:1' }]);

      // Never judged on whatever the scope happens to hold: without their ability, the type isn't asked.
      expect(abilities.primeCurrentUser).not.toHaveBeenCalled();
      expect(letter.authorize).not.toHaveBeenCalled();
      expect(reader.emit.mock.calls).toEqual([
        [LiveEvents.Unavailable, { topic: 'letter:1', code: 'LIVE_TOPIC_UNAVAILABLE' }],
      ]);
      expect(errors).toHaveBeenCalledTimes(1);
    });

    it("still checks every other subscriber when one socket can't leave its room (#1534)", async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const readers = Array.from({ length: LIVE_GRAPH_READ_BATCH_SIZE + 1 }, (_unused, index) =>
        socketOf(`s${index}`, `reader-${index}`, ['letter:1']),
      );
      recheck.attach(namespaceOf(readers));
      readers[0].leave.mockRejectedValueOnce(new Error('the adapter failed'));
      letter.authorize.mockResolvedValue({ allowed: false, refusal: 'not-found' });

      await recheck.recheck(letter, [{ topic: 'letter:1' }]);

      // The subscriber read after the failing one, in the next batch, is still revoked.
      for (const { emit } of readers) {
        expect(emit.mock.calls).toEqual([[LiveEvents.Revoked, { topic: 'letter:1', code: 'LIVE_TOPIC_NOT_FOUND' }]]);
      }

      expect(errors.mock.calls).toEqual([
        [expect.stringMatching(/socketId=s0 topic=letter:1: the adapter failed$/), expect.stringMatching(/\n\s+at /)],
      ]);
    });

    // A re-check of one subscriber never rejects, so a throw before the type
    // answers can't end its batch early and leave the later subscribers
    // unchecked (#1534).
    it('still checks every other subscriber when deciding whether a re-check stands throws for one (#1534)', async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const readers = Array.from({ length: LIVE_GRAPH_READ_BATCH_SIZE + 1 }, (_unused, index) =>
        socketOf(`s${index}`, `reader-${index}`, ['letter:1']),
      );
      recheck.attach(namespaceOf(readers));
      letter.authorize.mockResolvedValue({ allowed: false, refusal: 'not-found' });
      const mayAct = subscriptions.mayAct.bind(subscriptions);
      let broken = true;
      jest.spyOn(subscriptions, 'mayAct').mockImplementation((client, topic, ticket) => {
        if (client.id === 's0' && broken) {
          broken = false;
          throw new Error('the bookkeeping is broken');
        }

        return mayAct(client, topic, ticket);
      });

      await recheck.recheck(letter, [{ topic: 'letter:1' }]);

      // The one that threw couldn't be decided, so it fails closed; the rest, the next batch's included, are revoked.
      expect(readers[0].emit.mock.calls).toEqual([
        [LiveEvents.Unavailable, { topic: 'letter:1', code: 'LIVE_TOPIC_UNAVAILABLE' }],
      ]);
      for (const { emit } of readers.slice(1)) {
        expect(emit.mock.calls).toEqual([[LiveEvents.Revoked, { topic: 'letter:1', code: 'LIVE_TOPIC_NOT_FOUND' }]]);
      }

      expect(errors.mock.calls).toEqual([
        [
          expect.stringMatching(/socketId=s0 topic=letter:1: the bookkeeping is broken$/),
          expect.stringMatching(/\n\s+at /),
        ],
      ]);
    });

    it('sends nothing to a subscriber the type still allows with the state it last sent (#1534)', async () => {
      const reader = socketOf('s1', 'reader', ['letter:1']);
      recheck.attach(namespaceOf([reader]));
      subscriptions.joined(reader.socket, 'letter:1', { seen: 1 });

      await recheck.recheck(letter, [{ topic: 'letter:1' }]);

      expect(reader.emit).not.toHaveBeenCalled();
      expect(reader.leave).not.toHaveBeenCalled();
    });
  });

  describe("how subscribers' permissions are read (#1534)", () => {
    const manyReaders = (count: number): FakeSocket[] =>
      Array.from({ length: count }, (_unused, index) => socketOf(`s${index}`, `reader-${index}`, ['letter:1']));

    it('primes each subscriber with the ability loaded for them, before the type is asked (#1534)', async () => {
      const order: string[] = [];
      const [one, two] = [socketOf('s1', 'one', ['letter:1']), socketOf('s2', 'two', ['letter:1'])];
      recheck.attach(namespaceOf([one, two]));
      abilities.primeCurrentUser.mockImplementation((userId: string, ability: { abilityOf: string }) => {
        order.push(`prime ${userId} with ${ability.abilityOf}'s`);
      });
      letter.authorize.mockImplementation(async ({ userId }) => {
        order.push(`ask about ${userId}`);

        return ALLOWED;
      });

      await recheck.recheck(letter, [{ topic: 'letter:1' }]);

      expect(abilities.loadFreshUserAbilities.mock.calls).toEqual([[['one', 'two']]]);
      expect(order.filter((step) => step.includes('one'))).toEqual(["prime one with one's", 'ask about one']);
      expect(order.filter((step) => step.includes('two'))).toEqual(["prime two with two's", 'ask about two']);
    });

    it(`reads the permissions of at most ${LIVE_GRAPH_READ_BATCH_SIZE} subscribers at a time (#1534)`, async () => {
      const readers = manyReaders(2 * LIVE_GRAPH_READ_BATCH_SIZE + 50);
      recheck.attach(namespaceOf(readers));

      await recheck.recheck(letter, [{ topic: 'letter:1' }]);

      expect(abilities.loadFreshUserAbilities.mock.calls.map(([userIds]) => userIds.length)).toEqual([
        LIVE_GRAPH_READ_BATCH_SIZE,
        LIVE_GRAPH_READ_BATCH_SIZE,
        50,
      ]);
      expect(letter.authorize).toHaveBeenCalledTimes(readers.length);
    });

    it(`asks the type about at most ${LIVE_RECHECK_CONCURRENCY} subscribers at a time (#1534)`, async () => {
      const readers = manyReaders(3 * LIVE_RECHECK_CONCURRENCY + 5);
      recheck.attach(namespaceOf(readers));
      let underWay = 0;
      let most = 0;
      letter.authorize.mockImplementation(async () => {
        most = Math.max(most, ++underWay);
        await new Promise((resolve) => setImmediate(resolve));
        underWay--;

        return ALLOWED;
      });

      await recheck.recheck(letter, [{ topic: 'letter:1' }]);

      // A type's check may query the database, so a busy live topic never takes the whole connection pool.
      expect(most).toBe(LIVE_RECHECK_CONCURRENCY);
      expect(letter.authorize).toHaveBeenCalledTimes(readers.length);
    });

    it('runs one batch at a time across every re-check on the api process (#1534)', async () => {
      const [one, two] = [socketOf('s1', 'one', ['letter:1']), socketOf('s2', 'two', ['letter:2'])];
      recheck.attach(namespaceOf([one, two]));
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      abilities.loadFreshUserAbilities.mockImplementationOnce(async (userIds: readonly string[]) => {
        await gate;

        return new Map(userIds.map((userId) => [userId, { abilityOf: userId }]));
      });

      const first = recheck.recheck(letter, [{ topic: 'letter:1' }]);
      const second = recheck.recheck(letter, [{ topic: 'letter:2' }]);
      await new Promise((resolve) => setImmediate(resolve));

      // A burst of domain events holds one batch's graphs and connections, not one batch's for each.
      expect(abilities.loadFreshUserAbilities.mock.calls).toEqual([[['one']]]);

      release();
      await Promise.all([first, second]);

      expect(abilities.loadFreshUserAbilities.mock.calls).toEqual([[['one']], [['two']]]);
      expect(askedOf(letter)).toEqual(['one', 'two']);
    });

    it(`asks the type about at most ${LIVE_RECHECK_CONCURRENCY} subscribers at a time across every re-check (#1534)`, async () => {
      const readers = manyReaders(2 * LIVE_RECHECK_CONCURRENCY);
      const others = Array.from({ length: 2 * LIVE_RECHECK_CONCURRENCY }, (_unused, index) =>
        socketOf(`o${index}`, `other-${index}`, ['letter:2']),
      );
      recheck.attach(namespaceOf([...readers, ...others]));
      let underWay = 0;
      let most = 0;
      letter.authorize.mockImplementation(async () => {
        most = Math.max(most, ++underWay);
        await new Promise((resolve) => setImmediate(resolve));
        underWay--;

        return ALLOWED;
      });

      await Promise.all([
        recheck.recheck(letter, [{ topic: 'letter:1' }]),
        recheck.recheck(letter, [{ topic: 'letter:2' }]),
      ]);

      expect(most).toBe(LIVE_RECHECK_CONCURRENCY);
      expect(letter.authorize).toHaveBeenCalledTimes(readers.length + others.length);
    });

    it('drops only the subscribers whose permissions could not be read, and still checks the rest (#1534)', async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const readers = manyReaders(LIVE_GRAPH_READ_BATCH_SIZE + 1);
      recheck.attach(namespaceOf(readers));
      abilities.loadFreshUserAbilities.mockRejectedValueOnce(databaseUnreachable());

      await recheck.recheck(letter, [{ topic: 'letter:1' }]);

      const [last, ...firstBatch] = [...readers].reverse();
      for (const { emit, leave } of firstBatch) {
        expect(emit.mock.calls).toEqual([
          [LiveEvents.Unavailable, { topic: 'letter:1', code: 'DATABASE_UNAVAILABLE' }],
        ]);
        expect(leave).toHaveBeenCalledWith(liveTopicRoom('letter:1'));
      }

      expect(askedOf(letter)).toEqual([`reader-${LIVE_GRAPH_READ_BATCH_SIZE}`]);
      expect(last.leave).not.toHaveBeenCalled();
      // One line for the read that failed, not one for each subscriber it dropped.
      expect(errors).toHaveBeenCalledTimes(1);
    });

    it("loads a user's ability once for every live topic and socket of theirs a sweep hands over, and marks nothing stale (#1534)", async () => {
      const [first, second] = [
        socketOf('s1', 'reader', ['letter:1', 'parcel:1']),
        socketOf('s2', 'reader', ['letter:1']),
      ];
      recheck.attach(namespaceOf([first, second]));
      const subscribe = subscriptions.beginSubscribe(first.socket, 'letter:2', 'letter', latestLiveFrameArrival() + 1);

      await recheck.recheckSubscriptions([
        { client: first.socket, topic: 'letter:1' },
        { client: first.socket, topic: 'parcel:1' },
        { client: second.socket, topic: 'letter:1' },
      ]);

      expect(abilities.loadFreshUserAbilities.mock.calls).toEqual([[['reader']]]);
      expect(askedOf(letter)).toEqual(['reader', 'reader']);
      expect(askedOf(parcel)).toEqual(['reader']);
      expect(subscribe.stale).toBe(false);
    });

    // A sweep that dropped everyone it couldn't read would, in a database
    // outage, send every live socket back to subscribe at once as the
    // database recovers. No event says anything changed, so they are kept
    // until the next sweep, as the sweep keeps a session it couldn't look up
    // (#1537).
    it('keeps the subscribers of a sweep whose permissions could not be read, and still checks the rest (#1537)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const readers = manyReaders(LIVE_GRAPH_READ_BATCH_SIZE + 1);
      recheck.attach(namespaceOf(readers));
      abilities.loadFreshUserAbilities.mockRejectedValueOnce(databaseUnreachable());

      await recheck.recheckSubscriptions(readers.map(({ socket }) => ({ client: socket, topic: 'letter:1' })));

      const [last, ...firstBatch] = [...readers].reverse();
      for (const { emit, leave } of firstBatch) {
        expect(emit).not.toHaveBeenCalled();
        expect(leave).not.toHaveBeenCalled();
      }

      expect(askedOf(letter)).toEqual([`reader-${LIVE_GRAPH_READ_BATCH_SIZE}`]);
      expect(last.leave).not.toHaveBeenCalled();
      // One warning for the read that failed, and no error: nothing is lost.
      expect(warn.mock.calls).toEqual([
        [
          expect.stringMatching(
            new RegExp(
              `^Live re-check could not read the permissions of ${LIVE_GRAPH_READ_BATCH_SIZE} subscribers, who keep`,
            ),
          ),
        ],
      ]);
      expect(errors).not.toHaveBeenCalled();
    });

    // A sweep that ends without a verdict must not stand in the way of an
    // older re-check's, or a subscriber it refused would stay in the room
    // until the next re-check of their live topic (#1537).
    it("still revokes on an older re-check's refusal when a sweep that began after it could not read permissions (#1537)", async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const reader = socketOf('s1', 'reader', ['letter:1']);
      recheck.attach(namespaceOf([reader]));
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      abilities.loadFreshUserAbilities
        .mockImplementationOnce(async (userIds: readonly string[]) => {
          await gate;

          return new Map(userIds.map((userId) => [userId, { abilityOf: userId }]));
        })
        .mockRejectedValueOnce(databaseUnreachable());
      letter.authorize.mockResolvedValue({ allowed: false, refusal: 'not-found' });

      const refusal = recheck.recheck(letter, [{ topic: 'letter:1' }]);
      const sweep = recheck.recheckSubscriptions([{ client: reader.socket, topic: 'letter:1' }]);
      release();
      await Promise.all([refusal, sweep]);

      expect(abilities.loadFreshUserAbilities).toHaveBeenCalledTimes(2);
      expect(reader.emit.mock.calls).toEqual([
        [LiveEvents.Revoked, { topic: 'letter:1', code: 'LIVE_TOPIC_NOT_FOUND' }],
      ]);
      expect(reader.leave).toHaveBeenCalledWith(liveTopicRoom('letter:1'));
    });
  });

  // A check or a read that never answers must not hold back every re-check on
  // the api process, and must not leave a subscriber who may have lost access
  // in the room until it does (#1534).
  describe('what a re-check does with a call that never answers (#1534)', () => {
    /** A promise that never settles, as from a database connection that stopped answering. */
    const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

    beforeEach(() => {
      // Only the deadline's timer is faked: the specs' own yields still run.
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it(`drops a subscriber whose check hasn't answered within ${LIVE_RECHECK_DEADLINE_MS}ms, and lets the next re-check run (#1534)`, async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const [stuck, later] = [socketOf('s1', 'stuck', ['letter:1']), socketOf('s2', 'later', ['letter:2'])];
      recheck.attach(namespaceOf([stuck, later]));
      letter.authorize.mockImplementation(async ({ userId }) => (userId === 'stuck' ? never() : ALLOWED));

      const first = recheck.recheck(letter, [{ topic: 'letter:1' }]);
      const second = recheck.recheck(letter, [{ topic: 'letter:2' }]);
      await jest.advanceTimersByTimeAsync(LIVE_RECHECK_DEADLINE_MS - 1);

      expect(askedOf(letter)).toEqual(['stuck']);

      await jest.advanceTimersByTimeAsync(1);
      await Promise.all([first, second]);

      expect(stuck.emit.mock.calls).toEqual([
        [LiveEvents.Unavailable, { topic: 'letter:1', code: 'LIVE_TOPIC_UNAVAILABLE' }],
      ]);
      expect(stuck.leave).toHaveBeenCalledWith(liveTopicRoom('letter:1'));
      expect(askedOf(letter)).toEqual(['stuck', 'later']);
      expect(later.leave).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledTimes(1);
    });

    it(`drops the subscribers whose permissions haven't been read within ${LIVE_RECHECK_DEADLINE_MS}ms (#1534)`, async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const reader = socketOf('s1', 'reader', ['letter:1']);
      recheck.attach(namespaceOf([reader]));
      abilities.loadFreshUserAbilities.mockImplementationOnce(never);

      const done = recheck.recheck(letter, [{ topic: 'letter:1' }]);
      await jest.advanceTimersByTimeAsync(LIVE_RECHECK_DEADLINE_MS);
      await done;

      expect(reader.emit.mock.calls).toEqual([
        [LiveEvents.Unavailable, { topic: 'letter:1', code: 'LIVE_TOPIC_UNAVAILABLE' }],
      ]);
      expect(letter.authorize).not.toHaveBeenCalled();
    });

    it('keeps counting a check past its deadline against the limit until it really settles (#1534)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const stuck = socketOf('stuck', 'stuck', ['letter:1']);
      const readers = Array.from({ length: 2 * LIVE_RECHECK_CONCURRENCY }, (_unused, index) =>
        socketOf(`s${index}`, `reader-${index}`, ['letter:2']),
      );
      recheck.attach(namespaceOf([stuck, ...readers]));
      let underWay = 0;
      let most = 0;
      letter.authorize.mockImplementation(async ({ userId }) => {
        if (userId === 'stuck') {
          return never();
        }

        most = Math.max(most, ++underWay);
        await new Promise((resolve) => setImmediate(resolve));
        underWay--;

        return ALLOWED;
      });

      const first = recheck.recheck(letter, [{ topic: 'letter:1' }]);
      await jest.advanceTimersByTimeAsync(LIVE_RECHECK_DEADLINE_MS);
      await first;
      await recheck.recheck(letter, [{ topic: 'letter:2' }]);

      // The stalled check may still hold a database connection.
      expect(most).toBe(LIVE_RECHECK_CONCURRENCY - 1);
      expect(letter.authorize).toHaveBeenCalledTimes(readers.length + 1);
    });
  });
});
