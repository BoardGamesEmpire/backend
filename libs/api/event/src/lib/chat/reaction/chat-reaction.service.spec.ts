import type { Actor } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import { EventChatAccess, EventParticipationStatus, SystemRole } from '@bge/database';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockDatabaseService } from '@bge/testing';
import {
  createMockAbilityService,
  createMockDatabaseService,
  createTestingModuleWithDb,
  MOCK_RESOURCE_CONDITION,
  rawQueryText,
} from '@bge/testing';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import { inspect } from 'node:util';
import { ChatMessageService } from '../chat-message.service';
import type { ChatMessageRow } from '../chat-message.view';
import { CHAT_MESSAGE_SELECT } from '../chat-message.view';
import { ChatReactionChangedEvent } from '../events/chat.events';
import { ChatReactionService, MAX_DISTINCT_REACTIONS } from './chat-reaction.service';

const SENT = new Date('2026-11-26T12:00:00.000Z');
const DELETED = new Date('2026-11-26T12:10:00.000Z');
const NOW = new Date('2026-12-22T12:00:00.000Z');
const MUTED_UNTIL = new Date('2999-01-01T00:00:00.000Z');

/** The reactor, who is not the message's author. */
const USER: Actor = { kind: 'user', userId: 'user-1' };

/** A thumbs up, and a heart in both of its spellings, the second of which is the stored one. */
const THUMBS = '👍';
const HEART_TEXT_STYLE = '\u2764';
const HEART = '\u2764\uFE0F';

/** `count` distinct emoji, none of them the thumbs up or the heart. */
const distinctEmoji = (count: number): string[] =>
  Array.from({ length: count }, (_, n) => String.fromCodePoint(0x1f600 + n));

const READ = { permission: { slug: 'read:event_chat_message' } };
const POST = { permission: { slug: 'create:event_chat_message' } };

const CHAT_OFF = {
  chatEnabled: false,
  chatReadAccess: EventChatAccess.AllAttendees,
  chatPostAccess: EventChatAccess.AllAttendees,
  chatSpectatorsMayPost: false,
};

/** An attending participant's row, as the facts read selects it, under the event policy's defaults. */
const facts = (overrides: object = {}) => ({
  id: 'attendee-1',
  status: EventParticipationStatus.Attending,
  role: { role: { name: SystemRole.EventParticipant, permissions: [READ, POST] } },
  event: { cancelledAt: null, archivedAt: null, policy: null },
  chatState: null,
  ...overrides,
});

/** Each way the facts refuse a post to someone who still reads the chat. */
const POST_REFUSALS: [string, string, object][] = [
  [
    'a cancelled event',
    'EVENT_CHAT_READ_ONLY',
    { event: { cancelledAt: new Date(0), archivedAt: null, policy: null } },
  ],
  [
    'an archived event',
    'EVENT_CHAT_READ_ONLY',
    { event: { cancelledAt: null, archivedAt: new Date(0), policy: null } },
  ],
  ['a host mute', 'EVENT_CHAT_MUTED', { chatState: { hostMutedAt: new Date(0), hostMutedUntil: MUTED_UNTIL } }],
  [
    'an event role that may not post',
    'EVENT_CHAT_POST_NOT_ALLOWED',
    { role: { role: { name: SystemRole.EventSpectator, permissions: [READ] } } },
  ],
];

const NON_USERS: [string, Actor | null][] = [
  ['a missing actor', null],
  ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-1' }],
  ['a plugin acting for a user', { kind: 'plugin', pluginId: 'plugin-1', unit: SERVER_PLUGIN_UNIT, trigger: USER }],
  ['the system', { kind: 'system', reason: 'test' }],
  ['a foreign system', { kind: 'external', system: 'gateway', identifier: 'gw-1' }],
  ['an anonymous user', { kind: 'anonymous', userId: 'user-1' }],
];

interface Reaction {
  readonly emoji: string;
  readonly userId: string;
}

/** A message as a reaction finds it under its row's lock: another user's, standing, unless it says otherwise. */
interface LockedMessage {
  readonly authorId: string | null;
  readonly deletedAt: Date | null;
  readonly eventId: string;
  readonly id: string;
  readonly reactions: readonly Reaction[];
  readonly sequence: number;
}

const message = (overrides: Partial<LockedMessage> = {}): LockedMessage => ({
  id: 'message-1',
  eventId: 'event-1',
  authorId: 'user-2',
  sequence: 7,
  deletedAt: null,
  reactions: [],
  ...overrides,
});

/** A chat message's row as the view's select reads it, which the answer is read from. */
const row = (overrides: Partial<ChatMessageRow> = {}): ChatMessageRow => ({
  id: 'message-1',
  eventId: 'event-1',
  sequence: 7,
  revision: 2,
  body: 'the quick brown fox',
  mentionedUserIds: [],
  clientRequestId: null,
  occurrenceId: null,
  occurrenceTagged: false,
  occurrenceLabel: null,
  occurrenceStartDate: null,
  createdAt: SENT,
  editedAt: null,
  deletedAt: null,
  author: { id: 'user-2', username: 'ana', profile: null },
  reactions: [{ emoji: HEART, userId: 'user-1' }],
  replyTo: null,
  ...overrides,
});

const textOf = (value: unknown): string => inspect(value, { depth: null });

describe('ChatReactionService (#1548)', () => {
  let service: ChatReactionService;

  /** The service's own client: what runs on it runs outside any transaction. */
  let db: MockDatabaseService;

  /** The client the transaction is handed. */
  let tx: MockDatabaseService;

  /** Every step in the order it ran: the mocks count their calls apart. */
  let order: string[];

  /** Everything handed to the logger, at any level. */
  let logged: unknown[];

  /** What the message's read within the caller's ability finds. */
  let readable: { id: string } | null;

  /** The caller's own reaction with the emoji, as the look before the transaction finds it. */
  let held: { id: string } | null;

  /** What the lock on the message's row finds. */
  let lockedRows: { id: string }[];

  /** What the message holds once its row is locked. */
  let locked: LockedMessage;

  /** How many of the caller's reaction rows a removal deletes. */
  let removedRows: number;

  /** What the commit throws, where it fails. */
  let commitError: Error | undefined;

  let emitter: { emit: jest.Mock; emitAsync: jest.Mock };

  const step = (name: string, answer: () => unknown) =>
    (async () => {
      order.push(name);

      return answer();
    }) as never;

  /** The same access before the transaction and under its locks. */
  const access = (overrides: object = {}) => {
    db.eventAttendee.findFirst.mockImplementation(step('db: access', () => facts(overrides)));
    tx.eventAttendee.findFirst.mockImplementation(step('tx: access', () => facts(overrides)));
  };

  const accessUnderLock = (overrides: object) =>
    tx.eventAttendee.findFirst.mockImplementation(step('tx: access', () => facts(overrides)));

  const add = (emoji: string = THUMBS, actor: Actor | null = USER) => service.add(actor, 'event-1', 'message-1', emoji);

  const remove = (emoji: string = THUMBS, actor: Actor | null = USER) =>
    service.remove(actor, 'event-1', 'message-1', emoji);

  const refusal = (status: number, code: string, fields: object = {}) => ({
    status,
    response: { statusCode: status, code, ...fields },
  });

  const nothingWritten = () => {
    for (const client of [db, tx]) {
      expect(client.eventChatReaction.create).not.toHaveBeenCalled();
      expect(client.eventChatReaction.deleteMany).not.toHaveBeenCalled();
      expect(client.eventChatMessage.update).not.toHaveBeenCalled();
      expect(client.eventChatMessage.updateMany).not.toHaveBeenCalled();
    }
  };

  const nothingEmitted = () => {
    expect(emitter.emit).not.toHaveBeenCalled();
    expect(emitter.emitAsync).not.toHaveBeenCalled();
  };

  const raisedRevision = () =>
    expect(tx.eventChatMessage.update.mock.calls).toEqual([
      [{ where: { id: 'message-1' }, data: { revision: { increment: 1 } }, select: { id: true } }],
    ]);

  const LOCKS = ['tx: lock user', 'tx: lock event', 'tx: lock attendee', 'tx: access'];

  beforeEach(async () => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });

    order = [];
    logged = [];
    readable = { id: 'message-1' };
    held = null;
    lockedRows = [{ id: 'message-1' }];
    locked = message();
    removedRows = 1;
    commitError = undefined;

    emitter = {
      emit: jest.fn().mockImplementation(() => {
        order.push('emit');

        return true;
      }),
      emitAsync: jest.fn(),
    };

    for (const level of ['debug', 'error', 'fatal', 'log', 'verbose', 'warn'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...lines: unknown[]) => {
        logged.push(...lines);
      });
    }

    const { module, db: moduleDb } = await createTestingModuleWithDb({
      providers: [
        ChatReactionService,
        ChatMessageService,
        ScopeComposer,
        { provide: AbilityService, useValue: createMockAbilityService() },
        { provide: EventEmitter2, useValue: emitter },
      ],
    });

    service = module.get(ChatReactionService);
    db = moduleDb;

    // Nest logs the module's start through the same logger.
    logged = [];

    tx = createMockDatabaseService();

    db.$transaction.mockImplementation((async (run: (client: MockDatabaseService) => Promise<unknown>) => {
      order.push('transaction opens');

      try {
        const result = await run(tx);

        if (commitError !== undefined) {
          throw commitError;
        }

        return result;
      } finally {
        order.push('transaction ends');
      }
    }) as never);

    access();

    db.eventChatMessage.findFirst.mockImplementation(step('db: readable', () => readable));
    db.eventChatMessage.findUnique.mockImplementation(step('db: answer', () => row()));
    db.eventChatReaction.findUnique.mockImplementation(step('db: held', () => held));

    tx.eventChatMessage.findUniqueOrThrow.mockImplementation(step('tx: message', () => locked));
    tx.eventChatMessage.update.mockImplementation(step('tx: revision', () => ({ id: 'message-1' })));
    tx.eventChatReaction.create.mockImplementation(step('tx: create', () => ({ id: 'reaction-1' })));
    tx.eventChatReaction.deleteMany.mockImplementation(step('tx: delete', () => ({ count: removedRows })));

    tx.$queryRaw.mockImplementation((async (query: unknown) => {
      const statement = rawQueryText(query);

      if (/FROM users .* FOR KEY SHARE$/.test(statement)) {
        order.push('tx: lock user');

        return [];
      }

      if (/FROM events .* FOR SHARE$/.test(statement)) {
        order.push('tx: lock event');

        return [];
      }

      if (/FROM event_attendees .* FOR SHARE$/.test(statement)) {
        order.push('tx: lock attendee');

        return [{ id: 'attendee-1' }];
      }

      if (statement === 'SELECT id FROM event_chat_messages WHERE id = ? AND event_id = ? FOR NO KEY UPDATE') {
        order.push('tx: lock message');

        return lockedRows;
      }

      throw new Error(`A statement a reaction should not run: ${statement}`);
    }) as never);
  });

  afterEach(() => {
    // No emoji is logged or emitted.
    expect(logged.map(textOf).join('\n')).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(emitter.emit.mock.calls.map(textOf).join('\n')).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(emitter.emitAsync).not.toHaveBeenCalled();

    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe.each<[string, (emoji?: string, actor?: Actor | null) => Promise<unknown>]>([
    ['adding', add],
    ['removing', remove],
  ])('%s a reaction', (_name, ask) => {
    it.each(['ok', '👍👍', ''])('refuses %j with 400 EVENT_CHAT_REACTION_INVALID, asking nothing', async (emoji) => {
      await expect(ask(emoji)).rejects.toMatchObject(refusal(Http.BadRequest, 'EVENT_CHAT_REACTION_INVALID'));
      expect(order).toEqual([]);
      nothingWritten();
    });

    it.each(NON_USERS)('refuses %s with 403 EVENT_CHAT_USER_REQUIRED, reading nothing', async (_who, actor) => {
      await expect(ask(THUMBS, actor)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_USER_REQUIRED'));
      expect(order).toEqual([]);
      nothingWritten();
    });

    it('answers someone removed from the event 404 EVENT_CHAT_NOT_FOUND, looking up no message', async () => {
      db.eventAttendee.findFirst.mockImplementation(step('db: access', () => null));

      await expect(ask()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
      expect(order).toEqual(['db: access']);
      nothingWritten();
    });

    it('answers a caller the chat is off for its refusal, looking up no message', async () => {
      access({ event: { cancelledAt: null, archivedAt: null, policy: CHAT_OFF } });

      await expect(ask()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_OFF'));
      expect(order).toEqual(['db: access']);
      nothingWritten();
    });

    it("reads the message within the caller's ability, in this event alone", async () => {
      await ask();

      expect(db.eventChatMessage.findFirst.mock.calls).toEqual([
        [{ where: { id: 'message-1', eventId: 'event-1', AND: [MOCK_RESOURCE_CONDITION] }, select: { id: true } }],
      ]);
    });

    // Another event's message, one that was never there and one the caller's
    // ability hides answer alike.
    it('answers a message the read finds none of 404, opening no transaction', async () => {
      readable = null;

      await expect(ask()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_MESSAGE_NOT_FOUND'));
      expect(db.$transaction).not.toHaveBeenCalled();
      nothingWritten();
      nothingEmitted();
    });

    // The message is the last row locked, as in an edit and a delete, and its
    // snapshot and reactions are read only once it is held.
    it("locks the caller's rows, then the message's, and reads the message only then", async () => {
      await ask();

      const values = tx.$queryRaw.mock.calls.map(([query]) => (query as Prisma.Sql).values);

      expect(values).toEqual([['user-1'], ['event-1'], ['event-1', 'user-1'], ['message-1', 'event-1']]);
      // Adding alone looks for a reaction the caller holds first.
      expect(order.filter((name) => name !== 'db: held').slice(0, 10)).toEqual([
        'db: access',
        'db: readable',
        'transaction opens',
        ...LOCKS,
        'tx: lock message',
        'tx: message',
        expect.stringMatching(/^tx: /),
      ]);
      expect(tx.eventChatMessage.findUniqueOrThrow.mock.calls[0][0]).toMatchObject({
        where: { id: 'message-1' },
        select: { deletedAt: true, reactions: { select: { emoji: true, userId: true } } },
      });
      expect(tx.eventChatMessage.findUniqueOrThrow.mock.calls[0][0].select).not.toHaveProperty('body');
    });

    it('answers 404 when the lock finds no message, reading and writing nothing', async () => {
      lockedRows = [];

      await expect(ask()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_MESSAGE_NOT_FOUND'));
      expect(tx.eventChatMessage.findUniqueOrThrow).not.toHaveBeenCalled();
      nothingWritten();
      nothingEmitted();
    });

    // Someone removed since the first read is refused under the lock.
    it('refuses a caller removed meanwhile, locking no message', async () => {
      tx.eventAttendee.findFirst.mockImplementation(step('tx: access', () => null));

      await expect(ask()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
      expect(order).not.toContain('tx: lock message');
      nothingWritten();
      nothingEmitted();
    });
  });

  describe('adding', () => {
    it.each(POST_REFUSALS)('refuses %s with 403 %s, opening no transaction', async (_name, code, overrides) => {
      access(overrides);

      await expect(add()).rejects.toMatchObject(refusal(Http.Forbidden, code));
      expect(order).toEqual(['db: access', 'db: readable', 'db: held']);
      nothingWritten();
      nothingEmitted();
    });

    it('says when a host mute ends', async () => {
      access(POST_REFUSALS[2][2]);

      await expect(add()).rejects.toMatchObject(
        refusal(Http.Forbidden, 'EVENT_CHAT_MUTED', { mutedUntil: MUTED_UNTIL.toISOString() }),
      );
    });

    // The access under the locks decides, not the one read before them.
    it.each(POST_REFUSALS)('refuses %s that came meanwhile, writing nothing', async (_name, code, overrides) => {
      accessUnderLock(overrides);

      await expect(add()).rejects.toMatchObject(refusal(Http.Forbidden, code));
      nothingWritten();
      nothingEmitted();
    });

    // A client that lost the first answer sends the same request again, and
    // must not be told the reaction was refused (ADR 0002).
    it.each(POST_REFUSALS)('answers a reaction the caller already has in %s', async (_name, _code, overrides) => {
      access(overrides);
      held = { id: 'reaction-1' };

      await expect(add(HEART_TEXT_STYLE)).resolves.toMatchObject({ id: 'message-1' });
      expect(db.eventChatReaction.findUnique.mock.calls).toEqual([
        [
          {
            where: { messageId_userId_emoji: { messageId: 'message-1', userId: 'user-1', emoji: HEART } },
            select: { id: true },
          },
        ],
      ]);
      expect(order).toEqual(['db: access', 'db: readable', 'db: held', 'db: answer']);
      nothingWritten();
      nothingEmitted();
    });

    // The first request can commit, and the refusal land, after this one looked.
    it.each(POST_REFUSALS)(
      'answers a reaction that was stored meanwhile, as was %s',
      async (_name, _code, overrides) => {
        accessUnderLock(overrides);
        locked = message({ reactions: [{ emoji: THUMBS, userId: 'user-1' }] });

        await expect(add()).resolves.toMatchObject({ id: 'message-1' });
        nothingWritten();
        nothingEmitted();
      },
    );

    // Another user's reaction, or the caller's own with another emoji, is not
    // the one asked for.
    it.each<[string, Reaction]>([
      ["another user's of the same emoji", { emoji: THUMBS, userId: 'user-2' }],
      ["the caller's own of another emoji", { emoji: HEART, userId: 'user-1' }],
    ])('still refuses under a host mute a message that holds %s', async (_whose, reaction) => {
      accessUnderLock(POST_REFUSALS[2][2]);
      locked = message({ reactions: [reaction] });

      await expect(add()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_MUTED'));
      nothingWritten();
    });

    it('refuses a deleted message with 409 EVENT_CHAT_MESSAGE_DELETED', async () => {
      locked = message({ deletedAt: DELETED });

      await expect(add()).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_MESSAGE_DELETED'));
      nothingWritten();
      nothingEmitted();
    });

    it('stores the reaction in its one form and raises the revision', async () => {
      await add(HEART_TEXT_STYLE);

      expect(tx.eventChatReaction.create.mock.calls).toEqual([
        [{ data: { messageId: 'message-1', userId: 'user-1', emoji: HEART }, select: { id: true } }],
      ]);
      raisedRevision();
    });

    it('writes nothing for a reaction the caller already has, in either spelling', async () => {
      locked = message({ reactions: [{ emoji: HEART, userId: 'user-1' }] });

      await expect(add(HEART_TEXT_STYLE)).resolves.toMatchObject({ id: 'message-1' });
      nothingWritten();
      nothingEmitted();
    });

    it("adds a reaction beside another user's of the same emoji", async () => {
      locked = message({ reactions: [{ emoji: THUMBS, userId: 'user-2' }] });

      await add();

      expect(tx.eventChatReaction.create).toHaveBeenCalledTimes(1);
    });

    it('has a cap of 20 different emoji', () => {
      expect(MAX_DISTINCT_REACTIONS).toBe(20);
    });

    it('refuses a twenty-first emoji with 409 EVENT_CHAT_TOO_MANY_REACTIONS, naming the cap', async () => {
      locked = message({ reactions: distinctEmoji(20).map((emoji) => ({ emoji, userId: 'user-2' })) });

      await expect(add()).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_TOO_MANY_REACTIONS', { max: 20 }));
      nothingWritten();
      nothingEmitted();
    });

    it('lets the caller join one of the twenty', async () => {
      const emoji = distinctEmoji(20);
      locked = message({ reactions: emoji.map((each) => ({ emoji: each, userId: 'user-2' })) });

      await add(emoji[5]);

      expect(tx.eventChatReaction.create).toHaveBeenCalledTimes(1);
    });

    // The cap counts emoji, not rows.
    it('adds a twentieth emoji, however many people hold each of the nineteen', async () => {
      locked = message({
        reactions: distinctEmoji(19).flatMap((emoji) => [
          { emoji, userId: 'user-2' },
          { emoji, userId: 'user-3' },
        ]),
      });

      await add();

      expect(tx.eventChatReaction.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('removing', () => {
    // Taking a reaction back needs no right to post.
    it.each(POST_REFUSALS)('works in %s', async (_name, _code, overrides) => {
      access(overrides);

      await remove();

      expect(tx.eventChatReaction.deleteMany).toHaveBeenCalledTimes(1);
    });

    it("deletes the caller's own row for the emoji, in its one form, and raises the revision", async () => {
      await remove(HEART_TEXT_STYLE);

      expect(tx.eventChatReaction.deleteMany.mock.calls).toStrictEqual([
        [{ where: { messageId: 'message-1', userId: 'user-1', emoji: HEART } }],
      ]);
      raisedRevision();
    });

    // A deleted message has no reaction rows left, so it takes this path too.
    it.each([
      ['a standing message', null],
      ['a deleted message', DELETED],
    ])('writes nothing for %s holding no such reaction of theirs', async (_name, deletedAt) => {
      locked = message({ deletedAt });
      removedRows = 0;

      await expect(remove()).resolves.toMatchObject({ id: 'message-1' });
      expect(tx.eventChatMessage.update).not.toHaveBeenCalled();
      nothingEmitted();
    });
  });

  describe.each<[string, () => Promise<unknown>]>([
    ['adding', () => add()],
    ['removing', () => remove()],
  ])('the answer and the event of %s', (_name, ask) => {
    it('emits the change once it has committed, then answers the message as it now stands', async () => {
      await expect(ask()).resolves.toMatchObject({
        id: 'message-1',
        revision: 2,
        reactions: [{ emoji: HEART, userIds: ['user-1'] }],
      });
      expect(order.slice(-3)).toEqual(['transaction ends', 'emit', 'db: answer']);
      expect(db.eventChatMessage.findUnique).toHaveBeenLastCalledWith({
        where: { id: 'message-1' },
        select: CHAT_MESSAGE_SELECT,
      });
    });

    it('emits a change that names the message, and neither the emoji nor who reacted', async () => {
      await ask();

      const snapshot = { id: 'message-1', eventId: 'event-1', authorId: 'user-2', sequence: 7, deletedAt: null };
      const [[name, event]] = emitter.emit.mock.calls;

      expect(emitter.emit).toHaveBeenCalledTimes(1);
      expect(name).toBe('event.chat.reaction_changed');
      expect(event).toBeInstanceOf(ChatReactionChangedEvent);
      expect(event.before).toStrictEqual(snapshot);
      expect(event.after).toStrictEqual(snapshot);
      expect(event.initiatedAt).toEqual(NOW);
      expect(textOf(event)).not.toContain('user-1');
    });

    it('announces nothing when the transaction fails to commit', async () => {
      commitError = new Error('the commit failed');

      await expect(ask()).rejects.toBe(commitError);
      nothingEmitted();
    });

    // A listener that throws would be answered as a refusal of a change that
    // has committed (#245).
    it('answers though a listener throws', async () => {
      emitter.emit.mockImplementation(() => {
        throw new Error('a listener broke');
      });

      await expect(ask()).resolves.toMatchObject({ id: 'message-1' });
      expect(logged.map(textOf).join('\n')).toContain('event.chat.reaction_changed (message message-1)');
    });
  });
});
