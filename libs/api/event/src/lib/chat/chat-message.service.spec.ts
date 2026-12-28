import type { Actor } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import { prepareChatMarkdown } from '@bge/content-format';
import type { Prisma } from '@bge/database';
import { Action, EventChatAccess, EventParticipationStatus, ResourceType, SystemRole } from '@bge/database';
import { uniqueViolationWithoutMeta } from '@bge/database/testing';
import type { AppAbility } from '@bge/permissions';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  createMockAbilityService,
  createMockDatabaseService,
  createTestingModuleWithDb,
  MOCK_RESOURCE_CONDITION,
  rawQueryText,
} from '@bge/testing';
import { createPrismaAbility } from '@casl/prisma';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import { inspect } from 'node:util';
import { ChatMessageService } from './chat-message.service';
import type { ChatMessageRow } from './chat-message.view';
import { CHAT_MESSAGE_SELECT } from './chat-message.view';
import type { ListChatMessagesQueryDto } from './dto/list-chat-messages.query.dto';
import type { SendChatMessageDto } from './dto/send-chat-message.dto';
import {
  ChatMessageDeletedEvent,
  ChatMessageEditedEvent,
  ChatMessageRemovedEvent,
  ChatMessageSentEvent,
} from './events/chat.events';

// The real Markdown, wrapped so a test can see when a message is parsed and
// when it is rendered, and stand in a message the real one can't produce.
jest.mock('@bge/content-format', () => {
  const actual = jest.requireActual<typeof import('@bge/content-format')>('@bge/content-format');

  return { ...actual, prepareChatMarkdown: jest.fn(actual.prepareChatMarkdown) };
});

const { prepareChatMarkdown: realPrepareChatMarkdown } =
  jest.requireActual<typeof import('@bge/content-format')>('@bge/content-format');

const prepare = jest.mocked(prepareChatMarkdown);

const SENT = new Date('2026-11-26T12:00:00.000Z');
const EDITED = new Date('2026-11-26T12:05:00.000Z');
const DELETED = new Date('2026-11-26T12:10:00.000Z');
const STARTS = new Date('2026-12-05T18:00:00.000Z');
const MUTED_UNTIL = new Date('2999-01-01T00:00:00.000Z');

const USER: Actor = { kind: 'user', userId: 'user-1' };

/**
 * A message's text. It may be stored and served, and nothing else: no log
 * line and no refusal may hold it. Every send below carries it unless it says
 * otherwise, so each test checks that.
 */
const TEXT = 'the quick brown fox';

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

/** Code that spells `count` distinct ids as mentions, which name nobody. */
const codeSpelling = (count: number): string =>
  `\`${Array.from({ length: count }, (_, n) => `<@code${n}>`).join(' ')}\``;

/** A mentioned user's attendee row, as the readers' read selects it: someone who reads the chat. */
const reader = (userId: string) => ({
  ...facts({ id: `attendee-of-${userId}` }),
  userId,
  user: { isAnonymous: false },
});

/** An attendee row as the view's mention read selects it. */
const named = (id: string, displayName: string | null = null) => ({
  user: { id, username: id, profile: { displayName } },
});

const AUTHOR = { id: 'user-1', username: 'uma', profile: { displayName: 'Uma', avatarUrl: null } };

/** A chat message's row as the view's select reads it. */
const row = (overrides: Partial<ChatMessageRow> = {}): ChatMessageRow => ({
  id: 'message-1',
  eventId: 'event-1',
  sequence: 7,
  revision: 1,
  body: TEXT,
  mentionedUserIds: [],
  clientRequestId: null,
  occurrenceId: null,
  occurrenceTagged: false,
  occurrenceLabel: null,
  occurrenceStartDate: null,
  createdAt: SENT,
  editedAt: null,
  deletedAt: null,
  author: AUTHOR,
  replyTo: null,
  reactions: [],
  ...overrides,
});

const NON_USERS: [string, Actor | null][] = [
  ['a missing actor', null],
  ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-1' }],
  ['a plugin acting for a user', { kind: 'plugin', pluginId: 'plugin-1', unit: SERVER_PLUGIN_UNIT, trigger: USER }],
  ['the system', { kind: 'system', reason: 'test' }],
  ['a foreign system', { kind: 'external', system: 'gateway', identifier: 'gw-1' }],
  ['an anonymous user', { kind: 'anonymous', userId: 'user-1' }],
];

/**
 * A logged or thrown value as text. An Error is written out with its message,
 * its stack and what it carries, its cause included, which no copy of its
 * enumerable properties holds. `JSON.stringify` makes `{}` of one, which would
 * hide a message's text in it.
 */
const textOf = (value: unknown): string =>
  value instanceof Error
    ? [value.message, value.stack, inspect(value, { depth: null })].join('\n')
    : inspect(value, { depth: null });

describe('ChatMessageService.send (#1545)', () => {
  let service: ChatMessageService;

  /** The service's own client: what runs on it runs outside any transaction. */
  let db: MockDatabaseService;

  /** The client the send's transaction is handed. */
  let tx: MockDatabaseService;

  /** Every step in the order it ran: the mocks count their calls apart. */
  let order: string[];

  /** Everything handed to the logger, at any level. */
  let logged: unknown[];

  /** Everything a send was refused with. */
  let thrown: unknown[];

  /** Who of the mentioned reads the chat when the message is first rendered, before the transaction. */
  let readersBefore: object[];

  /** Who of the mentioned reads the chat once the locks are held. */
  let readersUnderLock: object[];

  /** The attendees the view names a message's mentions from. */
  let attendees: object[];

  /** What each lookup of the key answers, the last for every lookup after it. */
  let keyed: (ChatMessageRow | null)[];

  /** What the key's lookup under the locks answers, which only a refused post asks. */
  let keyedUnderLock: { id: string } | null;

  /** The messages replied to that the caller's ability doesn't read. */
  let unreadParents: Set<string>;

  /**
   * The message as the read after the commit finds it. Left undefined, it is
   * what the insert was given, as the database's row would be.
   */
  let written: ChatMessageRow | null | undefined;

  let emitter: { emit: jest.Mock; emitAsync: jest.Mock };

  /** A mock's answer that also records the step. */
  const step = (name: string, answer: unknown) =>
    (async () => {
      order.push(name);

      return answer;
    }) as never;

  const send = (dto: Partial<SendChatMessageDto> = {}, actor: Actor | null = USER) => {
    const sending = service.send(actor, 'event-1', { body: TEXT, ...dto });

    sending.catch((error: unknown) => thrown.push(error));

    return sending;
  };

  /** The same users read the chat before the transaction and under its locks. */
  const reading = (...userIds: string[]) => {
    readersBefore = userIds.map(reader);
    readersUnderLock = userIds.map(reader);
  };

  /** The data the message was inserted with. */
  const insertedData = () => tx.eventChatMessage.create.mock.calls[0][0].data;

  /** How often the message was rendered. */
  const renders = () => order.filter((name) => name === 'render').length;

  const refusal = (status: number, code: string, fields: object = {}) => ({
    status,
    response: { statusCode: status, code, ...fields },
  });

  const nothingWritten = () => {
    for (const client of [db, tx]) {
      expect(client.eventChatMessage.create).not.toHaveBeenCalled();
      expect(client.eventChatMessage.update).not.toHaveBeenCalled();
      expect(client.eventChatMessage.updateMany).not.toHaveBeenCalled();
      expect(client.eventChatState.upsert).not.toHaveBeenCalled();
      expect(client.eventChatCounter.upsert).not.toHaveBeenCalled();
      expect(client.$executeRaw).not.toHaveBeenCalled();
    }

    expect(order).not.toContain('tx: counter');
  };

  beforeEach(async () => {
    order = [];
    logged = [];
    thrown = [];
    readersBefore = [];
    readersUnderLock = [];
    attendees = [];
    keyed = [null];
    keyedUnderLock = null;
    unreadParents = new Set();
    written = undefined;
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

    prepare.mockReset();
    prepare.mockImplementation((markdown) => {
      order.push('parse');
      const prepared = realPrepareChatMarkdown(markdown);

      return {
        mentionIds: prepared.mentionIds,
        render: (readers) => {
          order.push('render');

          return prepared.render(readers);
        },
      };
    });

    const { module, db: moduleDb } = await createTestingModuleWithDb({
      providers: [
        ChatMessageService,
        ScopeComposer,
        { provide: AbilityService, useValue: createMockAbilityService() },
        { provide: EventEmitter2, useValue: emitter },
      ],
    });

    service = module.get(ChatMessageService);
    db = moduleDb;

    // Nest logs the module's start through the same logger.
    logged = [];

    tx = createMockDatabaseService();

    db.$transaction.mockImplementation((async (run: (client: MockDatabaseService) => Promise<unknown>) => {
      order.push('transaction opens');

      try {
        return await run(tx);
      } finally {
        order.push('transaction ends');
      }
    }) as never);

    db.eventAttendee.findFirst.mockImplementation(step('db: access', facts()));

    // Two reads share this mock. The readers' read selects the facts access
    // is decided from, an RSVP among them; the view's selects names alone.
    db.eventAttendee.findMany.mockImplementation((async ({ select }: { select: object }) => {
      const isReadersRead = 'status' in select;
      order.push(isReadersRead ? 'db: readers' : 'db: names');

      return isReadersRead ? readersBefore : attendees;
    }) as never);

    // Two reads share this mock too: the key's lookup, and the message's read
    // by id once it is committed.
    let lookups = 0;
    db.eventChatMessage.findUnique.mockImplementation((async ({ where }: { where: object }) => {
      if ('id' in where) {
        order.push('db: message');

        return written;
      }

      order.push(lookups === 0 ? 'db: key' : 'db: key again');
      lookups += 1;

      return keyed[Math.min(lookups, keyed.length) - 1];
    }) as never);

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

      if (/^INSERT INTO event_chat_counters/.test(statement)) {
        order.push('tx: counter');

        return [{ last_sequence: 8 }];
      }

      throw new Error(`A statement the send should not run: ${statement}`);
    }) as never);

    tx.eventAttendee.findFirst.mockImplementation(step('tx: access', facts()));
    tx.eventAttendee.findMany.mockImplementation((async () => {
      order.push('tx: readers');

      return readersUnderLock;
    }) as never);
    tx.eventChatMessage.findUnique.mockImplementation((async () => {
      order.push('tx: key');

      return keyedUnderLock;
    }) as never);
    tx.eventChatMessage.findFirst.mockImplementation(step('tx: reply', { id: 'message-0' }));

    // Which of the messages the answer replies to the caller reads.
    db.eventChatMessage.findMany.mockImplementation((async ({ where }: { where: { id: { in: string[] } } }) => {
      order.push('db: parents');

      return where.id.in.filter((id) => !unreadParents.has(id)).map((id) => ({ id }));
    }) as never);
    tx.eventOccurrence.findUnique.mockImplementation(
      step('tx: occurrence', { id: 'occurrence-1', label: 'Day 1', startDate: STARTS }),
    );
    tx.eventChatState.upsert.mockImplementation(step('tx: last read', { id: 'state-1' }));

    tx.eventChatMessage.create.mockImplementation((async ({
      data,
    }: {
      data: Prisma.EventChatMessageUncheckedCreateInput;
    }) => {
      order.push('tx: insert');

      if (written === undefined) {
        written = row({
          id: 'message-8',
          sequence: data.sequence,
          body: data.body ?? null,
          mentionedUserIds: Array.isArray(data.mentionedUserIds) ? data.mentionedUserIds : [],
          clientRequestId: data.clientRequestId ?? null,
          occurrenceId: data.occurrenceId ?? null,
          occurrenceTagged: data.occurrenceTagged ?? false,
          occurrenceLabel: data.occurrenceLabel ?? null,
          occurrenceStartDate: data.occurrenceStartDate instanceof Date ? data.occurrenceStartDate : null,
        });
      }

      return { id: 'message-8' };
    }) as never);
  });

  afterEach(() => {
    // Nothing logs or emits a message's text, and no refusal carries it.
    expect(emitter.emit.mock.calls.map(textOf).join('\n')).not.toContain(TEXT);
    expect(emitter.emitAsync).not.toHaveBeenCalled();
    expect(logged.map(textOf).join('\n')).not.toContain(TEXT);
    expect(thrown.map(textOf).join('\n')).not.toContain(TEXT);

    jest.restoreAllMocks();
  });

  // The guard above reads an Error's message, which `JSON.stringify` drops.
  it('reads the text an Error holds, as the guard on every test here does', () => {
    expect(JSON.stringify(new Error(TEXT))).toBe('{}');
    expect(textOf(new Error(TEXT))).toContain(TEXT);
    expect(textOf(Object.assign(new Error('refused'), { response: { fields: [TEXT] } }))).toContain(TEXT);
    expect(textOf(new Error('refused', { cause: new Error(TEXT) }))).toContain(TEXT);
    expect(textOf(new Error('refused', { cause: { fields: { lines: [{ text: TEXT }] } } }))).toContain(TEXT);
    expect(textOf({ lines: [TEXT] })).toContain(TEXT);
  });

  describe('who may send', () => {
    it.each(NON_USERS)('refuses %s with 403 EVENT_CHAT_USER_REQUIRED, reading nothing', async (_name, actor) => {
      await expect(send({ clientRequestId: 'key-1' }, actor)).rejects.toMatchObject(
        refusal(Http.Forbidden, 'EVENT_CHAT_USER_REQUIRED'),
      );
      expect(order).toEqual([]);
    });

    it("reads the caller's access to the event chat before the key is looked up", async () => {
      await send({ clientRequestId: 'key-1' });

      expect(order.slice(0, 2)).toEqual(['db: access', 'db: key']);
      expect(db.eventAttendee.findFirst.mock.calls[0][0]?.where).toMatchObject({
        userId: 'user-1',
        eventId: 'event-1',
      });
    });

    // A retry after the author was removed answers 404, never the message
    // (#1545): the key is not even looked up.
    it('answers a removed author 404 EVENT_CHAT_NOT_FOUND, though their key names a message', async () => {
      db.eventAttendee.findFirst.mockImplementation(step('db: access', null));
      keyed = [row({ clientRequestId: 'key-1' })];

      await expect(send({ clientRequestId: 'key-1' })).rejects.toMatchObject(
        refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'),
      );
      expect(order).toEqual(['db: access']);
      expect(db.eventChatMessage.findUnique).not.toHaveBeenCalled();
    });

    it('answers a caller who may not read the chat its refusal, though their key names a message', async () => {
      db.eventAttendee.findFirst.mockImplementation(
        step('db: access', facts({ event: { cancelledAt: null, archivedAt: null, policy: CHAT_OFF } })),
      );
      keyed = [row({ clientRequestId: 'key-1' })];

      await expect(send({ clientRequestId: 'key-1' })).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_OFF'));
      expect(order).toEqual(['db: access']);
    });
  });

  describe('a send repeated with its key', () => {
    const original = row({ id: 'message-5', sequence: 5, body: `first: ${TEXT}`, clientRequestId: 'key-1' });

    beforeEach(() => {
      keyed = [original];
    });

    // Per event and author (#1545): the same key in another event, or from
    // another author, finds nothing here.
    it('looks the key up by event, author and client request id, as the view reads a message', async () => {
      await send({ clientRequestId: 'key-1' });

      expect(db.eventChatMessage.findUnique).toHaveBeenCalledTimes(1);
      expect(db.eventChatMessage.findUnique).toHaveBeenCalledWith({
        where: {
          eventId_authorId_clientRequestId: { eventId: 'event-1', authorId: 'user-1', clientRequestId: 'key-1' },
        },
        select: CHAT_MESSAGE_SELECT,
      });
    });

    it('answers the message the key names, and writes nothing', async () => {
      await expect(send({ clientRequestId: 'key-1', body: 'second' })).resolves.toMatchObject({
        id: 'message-5',
        sequence: 5,
        body: `first: ${TEXT}`,
        clientRequestId: 'key-1',
      });

      expect(order).toEqual(['db: access', 'db: key']);
      expect(db.$transaction).not.toHaveBeenCalled();
      nothingWritten();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    // The access read before the lookup is the only one: a repeat is not
    // judged again under a lock.
    it('reads access once, and never parses what the repeat sends', async () => {
      await send({ clientRequestId: 'key-1' });

      expect(db.eventAttendee.findFirst).toHaveBeenCalledTimes(1);
      expect(tx.eventAttendee.findFirst).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
    });

    // A repeat needs read access only, so a send that succeeded still answers
    // once the event is cancelled or its author is under a host mute (#1545).
    it.each(POST_REFUSALS)('answers it though posting is now refused by %s', async (_name, _code, overrides) => {
      db.eventAttendee.findFirst.mockImplementation(step('db: access', facts(overrides)));

      await expect(send({ clientRequestId: 'key-1' })).resolves.toMatchObject({ id: 'message-5' });
      expect(order).toEqual(['db: access', 'db: key']);
    });

    it.each<[string, Partial<SendChatMessageDto>]>([
      ['a blank body', { body: '   ' }],
      ['more mentions than a message may hold', { body: Array.from({ length: 21 }, (_, n) => `<@u${n}>`).join(' ') }],
      ['a reply to a message that is not there', { replyToId: 'nowhere' }],
      ['an occurrence that is not the event’s', { occurrenceId: 'nowhere' }],
    ])('answers it whatever the repeat sends: %s', async (_name, dto) => {
      await expect(send({ clientRequestId: 'key-1', ...dto })).resolves.toMatchObject({ id: 'message-5' });
      expect(order).toEqual(['db: access', 'db: key']);
    });

    it('answers the message as it stands now: deleted since, with no text', async () => {
      keyed = [row({ ...original, body: null, deletedAt: DELETED })];

      await expect(send({ clientRequestId: 'key-1' })).resolves.toMatchObject({
        id: 'message-5',
        body: null,
        deletedAt: DELETED,
        mentions: [],
        reactions: [],
      });
    });

    it('answers the message as it stands now: edited since', async () => {
      keyed = [row({ ...original, body: 'changed', editedAt: EDITED })];

      await expect(send({ clientRequestId: 'key-1' })).resolves.toMatchObject({ body: 'changed', editedAt: EDITED });
    });

    it('answers it through the view, which names who it mentions', async () => {
      keyed = [row({ ...original, body: 'hi <@ana>', mentionedUserIds: ['ana'] })];
      attendees = [named('ana', 'Ana B')];

      await expect(send({ clientRequestId: 'key-1' })).resolves.toMatchObject({
        mentions: [{ userId: 'ana', username: 'ana', displayName: 'Ana B' }],
      });
      expect(order).toEqual(['db: access', 'db: key', 'db: names']);
    });

    it('logs the id of the message it answers, and none of its text', async () => {
      await send({ clientRequestId: 'key-1' });

      expect(logged).toEqual([expect.stringContaining('message-5')]);
    });
  });

  describe('two sends racing on one key', () => {
    const winner = row({ id: 'message-5', sequence: 5, body: `first: ${TEXT}`, clientRequestId: 'key-1' });

    // Both missed the lookup. The second insert waits on the first's, fails on
    // the key once that commits, and answers the message it made.
    it('answers the message the other send committed', async () => {
      keyed = [null, winner];
      tx.eventChatMessage.create.mockRejectedValue(uniqueViolationWithoutMeta());

      await expect(send({ clientRequestId: 'key-1' })).resolves.toMatchObject({ id: 'message-5', sequence: 5 });

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(order.slice(-2)).toEqual(['transaction ends', 'db: key again']);
      expect(tx.eventChatState.upsert).not.toHaveBeenCalled();
      // The winner's send announced the message.
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('throws the violation on when no message under the key explains it, logging no text', async () => {
      const violation = uniqueViolationWithoutMeta();
      tx.eventChatMessage.create.mockRejectedValue(violation);

      await expect(send({ clientRequestId: 'key-1' })).rejects.toBe(violation);
      expect(order.slice(-2)).toEqual(['transaction ends', 'db: key again']);
      expect(logged).toEqual([expect.stringContaining('chat message send raised P2002')]);
    });
  });

  describe('a send with no key', () => {
    it.each([[undefined], [null], [''], ['   ']])('looks nothing up for the key %p, and stores none', async (key) => {
      await send({ clientRequestId: key });

      expect(order).not.toContain('db: key');
      expect(insertedData()).toMatchObject({ clientRequestId: null });
    });

    it('stores a padded key trimmed, as it is looked up', async () => {
      await send({ clientRequestId: '  key-1 ' });

      expect(db.eventChatMessage.findUnique.mock.calls[0][0]?.where).toEqual({
        eventId_authorId_clientRequestId: { eventId: 'event-1', authorId: 'user-1', clientRequestId: 'key-1' },
      });
      expect(insertedData()).toMatchObject({ clientRequestId: 'key-1' });
    });
  });

  describe('what is refused before the transaction', () => {
    // A post the access just read refuses is refused there, so nothing is
    // parsed and nothing is locked for it.
    it.each(POST_REFUSALS)('refuses a post in %s with 403 %s, parsing nothing', async (_name, code, overrides) => {
      db.eventAttendee.findFirst.mockImplementation(step('db: access', facts(overrides)));

      await expect(send({ clientRequestId: 'key-1' })).rejects.toMatchObject(refusal(Http.Forbidden, code));
      expect(order).toEqual(['db: access', 'db: key']);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('carries the end of a host mute', async () => {
      const [, , muted] = POST_REFUSALS[2];
      db.eventAttendee.findFirst.mockImplementation(step('db: access', facts(muted)));

      await expect(send()).rejects.toMatchObject(
        refusal(Http.Forbidden, 'EVENT_CHAT_MUTED', { mutedUntil: MUTED_UNTIL.toISOString() }),
      );
    });

    // Counted before anyone is looked up, so the refusal says nothing of who
    // reads the chat (#1545).
    it('refuses 21 distinct mentions with 400 EVENT_CHAT_TOO_MANY_MENTIONS, looking nobody up', async () => {
      const body = Array.from({ length: 21 }, (_, n) => `<@u${n}|${TEXT}>`).join(' ');

      await expect(send({ body })).rejects.toMatchObject(
        refusal(Http.BadRequest, 'EVENT_CHAT_TOO_MANY_MENTIONS', { max: 20 }),
      );
      expect(order).toEqual(['db: access', 'parse']);
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(tx.eventAttendee.findMany).not.toHaveBeenCalled();
      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
    });

    it('accepts 20 distinct mentions, and asks who of the 20 reads the chat', async () => {
      const ids = Array.from({ length: 20 }, (_, n) => `u${n}`);

      await expect(send({ body: ids.map((id) => `<@${id}>`).join(' ') })).resolves.toMatchObject({ sequence: 8 });

      for (const client of [db, tx]) {
        expect(client.eventAttendee.findMany.mock.calls[0][0]?.where).toMatchObject({
          eventId: 'event-1',
          userId: { in: ids },
        });
      }
    });

    it('counts a user mentioned twice once', async () => {
      const ids = Array.from({ length: 20 }, (_, n) => `u${n}`);
      const body = [...ids, 'u0', 'u1'].map((id) => `<@${id}>`).join(' ');

      await expect(send({ body })).resolves.toMatchObject({ sequence: 8 });
    });

    // A mention in code names nobody, so it counts only beside one that's kept.
    it('does not count what code spells as a mention', async () => {
      const body = `\`${Array.from({ length: 21 }, (_, n) => `<@u${n}>`).join(' ')}\``;

      await expect(send({ body })).resolves.toMatchObject({ sequence: 8 });
      expect(order).not.toContain('db: readers');
      expect(order).not.toContain('tx: readers');
    });

    // Code spells a mention of nobody, so however many ids it spells, a
    // mention beside them is kept and the text is stored as sent (#1545).
    it('takes code that spells more than 20 ids beside a mention that is kept', async () => {
      reading('ana');
      const body = `${codeSpelling(21)} <@ana>`;

      await send({ body });

      expect(insertedData().body).toBe(body);
    });

    // A message with nothing to show is refused before any lock is taken.
    it.each([
      ['an empty body', ''],
      ['a body of spaces', '   '],
      ['a body of line breaks', '\n\t\n'],
      ['an image alone', '![](https://t.example/x.png)'],
    ])('refuses %s with 400 EVENT_CHAT_MESSAGE_EMPTY, opening no transaction', async (_name, body) => {
      await expect(send({ body })).rejects.toMatchObject(refusal(Http.BadRequest, 'EVENT_CHAT_MESSAGE_EMPTY'));

      expect(order).toEqual(['db: access', 'parse', 'render']);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    // The real Markdown always leaves text where a mention stood, so this
    // message is stood in: what matters is where an empty one is refused.
    it('refuses a message that names someone and renders as nothing, opening no transaction', async () => {
      prepare.mockImplementation(() => {
        order.push('parse');

        return {
          mentionIds: ['ana'],
          render: () => {
            order.push('render');

            return { body: '', mentionIds: [] };
          },
        };
      });

      await expect(send()).rejects.toMatchObject(refusal(Http.BadRequest, 'EVENT_CHAT_MESSAGE_EMPTY'));
      expect(order).toEqual(['db: access', 'parse', 'db: readers', 'render']);
      expect(db.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('in the transaction', () => {
    /** A send that takes every step: it mentions, replies, is tagged and is keyed. */
    const everything: Partial<SendChatMessageDto> = {
      body: `${TEXT} <@ana|Ana B> and <@bob|Bob>`,
      clientRequestId: 'key-1',
      replyToId: 'message-0',
      occurrenceId: 'occurrence-1',
    };

    // Parsed and rendered before the transaction, for those of the mentioned
    // who read the chat then, so no lock is held while Markdown is parsed.
    // Under the locks the readers are read again, and the message is rendered
    // again only if they are not the same users: that render parses what it
    // wrote, the one parse a lock is ever held for. Nothing follows the
    // counter, whose lock makes every other send to the event wait, but the
    // insert and the chat state. The message is read as the view reads one
    // once the transaction has ended.
    it('runs each step in order', async () => {
      reading('ana');

      await send(everything);

      expect(order).toEqual([
        'db: access',
        'db: key',
        'parse',
        'db: readers',
        'render',
        'transaction opens',
        'tx: lock user',
        'tx: lock event',
        'tx: lock attendee',
        'tx: access',
        'tx: readers',
        'tx: reply',
        'tx: occurrence',
        'tx: counter',
        'tx: insert',
        'tx: last read',
        'transaction ends',
        'emit',
        'db: message',
        'db: names',
      ]);
    });

    it('asks for no readers of a message that names nobody', async () => {
      await send();

      expect(order).toEqual([
        'db: access',
        'parse',
        'render',
        'transaction opens',
        'tx: lock user',
        'tx: lock event',
        'tx: lock attendee',
        'tx: access',
        'tx: counter',
        'tx: insert',
        'tx: last read',
        'transaction ends',
        'emit',
        'db: message',
      ]);
    });

    it("locks the caller's rows for the event, as lockChatReader does", async () => {
      await send();

      const locks = tx.$queryRaw.mock.calls.slice(0, 3).map(([query]) => (query as Prisma.Sql).values);

      expect(locks).toEqual([['user-1'], ['event-1'], ['event-1', 'user-1']]);
    });

    // Someone removed since the first read is refused under the lock, where
    // their removal and this send take turns.
    it('refuses a caller removed meanwhile with 404 EVENT_CHAT_NOT_FOUND, writing nothing', async () => {
      tx.eventAttendee.findFirst.mockImplementation(step('tx: access', null));

      await expect(send(everything)).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
      expect(order.slice(-2)).toEqual(['tx: access', 'transaction ends']);
      nothingWritten();
    });

    // The first read let the post through. The access read under the locks
    // decides, before anyone is looked up for it but the key's message.
    it.each(POST_REFUSALS)(
      'refuses a post that %s refuses under the lock with 403 %s, writing nothing',
      async (_name, code, overrides) => {
        tx.eventAttendee.findFirst.mockImplementation(step('tx: access', facts(overrides)));

        await expect(send(everything)).rejects.toMatchObject(refusal(Http.Forbidden, code));
        expect(order.slice(-3)).toEqual(['tx: access', 'tx: key', 'transaction ends']);
        nothingWritten();
      },
    );

    // Two sends with one key both missed the first lookup. The other committed,
    // then a cancel or a host mute that waited on its locks committed, and this
    // one reads the refusal under its own. The key names a message, so it
    // answers that message as a replay would, which needs reading only.
    it.each(POST_REFUSALS)(
      'answers the message its key names when %s refuses the post under the lock, writing nothing',
      async (_name, _code, overrides) => {
        tx.eventAttendee.findFirst.mockImplementation(step('tx: access', facts(overrides)));
        keyedUnderLock = { id: 'message-5' };
        written = row({ id: 'message-5', sequence: 5, clientRequestId: 'key-1' });

        await expect(send(everything)).resolves.toMatchObject({ id: 'message-5', sequence: 5 });
        expect(order.slice(-4)).toEqual(['tx: access', 'tx: key', 'transaction ends', 'db: message']);
        expect(tx.eventChatMessage.findUnique).toHaveBeenCalledWith({
          where: {
            eventId_authorId_clientRequestId: { eventId: 'event-1', authorId: 'user-1', clientRequestId: 'key-1' },
          },
          select: { id: true },
        });
        nothingWritten();
        expect(emitter.emit).not.toHaveBeenCalled();
      },
    );

    it('looks no key up under the lock for a post refused with no key', async () => {
      tx.eventAttendee.findFirst.mockImplementation(step('tx: access', facts(POST_REFUSALS[0][2])));

      await expect(send({ ...everything, clientRequestId: undefined })).rejects.toMatchObject(
        refusal(Http.Forbidden, POST_REFUSALS[0][1]),
      );
      expect(order.slice(-2)).toEqual(['tx: access', 'transaction ends']);
    });

    describe('mentions', () => {
      it('asks who of the mentioned reads the chat before the transaction, and again under its locks', async () => {
        await send(everything);

        for (const client of [db, tx]) {
          expect(client.eventAttendee.findMany.mock.calls[0][0]?.where).toMatchObject({
            eventId: 'event-1',
            userId: { in: ['ana', 'bob'] },
            removedAt: null,
          });
        }

        expect(tx.eventAttendee.findMany).toHaveBeenCalledTimes(1);
      });

      // A mention of someone who can't read the chat is stored as text, so
      // nothing stored names them (#1545).
      it('stores a mention of a reader as its token, and any other as text', async () => {
        reading('ana');

        await send(everything);

        expect(insertedData()).toMatchObject({ body: `${TEXT} <@ana> and @Bob`, mentionedUserIds: ['ana'] });
      });

      it('stores every mention as text when none of the mentioned reads the chat', async () => {
        await send(everything);

        expect(insertedData()).toMatchObject({ body: `${TEXT} @Ana B and @Bob`, mentionedUserIds: [] });
      });

      // What a read serves as `mentions`, so that it parses nothing (#1954).
      it('stores the ids of the mentioned in the order the text names them (#1954)', async () => {
        reading('ana', 'bob');

        await send({ body: '<@bob> <@ana> <@bob>' });

        expect(insertedData()).toMatchObject({ mentionedUserIds: ['bob', 'ana'] });
      });

      // Rendering parses what it wrote, so it is done once, with no lock
      // held, wherever the same users read the chat under the locks.
      it.each([
        ['nobody', []],
        ['one of them', ['ana']],
        ['both, found in another order', ['bob', 'ana']],
      ])('renders once when %s reads the chat before and under the locks', async (_name, userIds) => {
        readersBefore = userIds.map(reader);
        readersUnderLock = [...userIds].reverse().map(reader);

        await send(everything);

        expect(renders()).toBe(1);
        expect(order.indexOf('render')).toBeLessThan(order.indexOf('transaction opens'));
      });

      // Someone stopped reading the chat between the first render and the
      // locks: a removal, an RSVP or a policy edit that committed in between.
      // The text rendered for them would name them, so it is rendered again,
      // under the locks, and that text is the one stored.
      it('renders again under the locks for a reader who no longer reads, and stores that text', async () => {
        readersBefore = [reader('ana'), reader('bob')];
        readersUnderLock = [reader('bob')];

        await send(everything);

        expect(order.slice(order.indexOf('tx: readers'), order.indexOf('tx: counter'))).toEqual([
          'tx: readers',
          'render',
          'tx: reply',
          'tx: occurrence',
        ]);
        expect(renders()).toBe(2);
        expect(insertedData()).toMatchObject({ body: `${TEXT} @Ana B and <@bob>`, mentionedUserIds: ['bob'] });
      });

      it('renders again under the locks for someone who reads only now, and stores that text', async () => {
        readersBefore = [];
        readersUnderLock = [reader('ana')];

        await send(everything);

        expect(renders()).toBe(2);
        expect(insertedData()).toMatchObject({ body: `${TEXT} <@ana> and @Bob`, mentionedUserIds: ['ana'] });
      });

      // As many read it, but not the same users.
      it('renders again when one reader has taken the place of another', async () => {
        readersBefore = [reader('ana')];
        readersUnderLock = [reader('bob')];

        await send(everything);

        expect(renders()).toBe(2);
        expect(insertedData()).toMatchObject({ body: `${TEXT} @Ana B and <@bob>` });
      });

      it('parses the message once, however often it is rendered', async () => {
        readersBefore = [reader('ana')];

        await send(everything);

        expect(order.filter((name) => name === 'parse')).toHaveLength(1);
        expect(prepare).toHaveBeenCalledTimes(1);
      });

      // Stood in, as above: the second render leaves nothing, and is refused
      // before the counter.
      it('refuses a message that renders as nothing under the locks with 400 EVENT_CHAT_MESSAGE_EMPTY', async () => {
        readersBefore = [reader('ana')];
        prepare.mockImplementation(() => ({
          mentionIds: ['ana'],
          render: (readers) => {
            order.push('render');

            return readers.has('ana') ? { body: 'hi <@ana>', mentionIds: ['ana'] } : { body: '', mentionIds: [] };
          },
        }));

        await expect(send(everything)).rejects.toMatchObject(refusal(Http.BadRequest, 'EVENT_CHAT_MESSAGE_EMPTY'));
        expect(order.slice(-3)).toEqual(['tx: readers', 'render', 'transaction ends']);
        nothingWritten();
      });
    });

    describe('a reply', () => {
      // The event's id and the caller's ceiling are in the where, so neither
      // a message of another event nor one the ability hides is found.
      // Nothing leaves out a deleted one: a reply to a message deleted since
      // is allowed (#1545).
      it("looks its message up in this event, within the caller's ceiling, deleted or not", async () => {
        await send({ replyToId: 'message-0' });

        expect(tx.eventChatMessage.findFirst).toHaveBeenCalledTimes(1);
        expect(tx.eventChatMessage.findFirst).toHaveBeenCalledWith({
          where: { id: 'message-0', eventId: 'event-1', AND: [MOCK_RESOURCE_CONDITION] },
          select: { id: true },
        });
        expect(insertedData()).toMatchObject({ replyToId: 'message-0' });
      });

      it('refuses one to a message not in this event chat, or hidden from the caller, with 400 EVENT_CHAT_REPLY_NOT_FOUND', async () => {
        tx.eventChatMessage.findFirst.mockImplementation(step('tx: reply', null));

        await expect(send({ replyToId: 'elsewhere' })).rejects.toMatchObject(
          refusal(Http.BadRequest, 'EVENT_CHAT_REPLY_NOT_FOUND'),
        );
        expect(order.slice(-2)).toEqual(['tx: reply', 'transaction ends']);
        nothingWritten();
      });

      it.each([[undefined], [null]])('looks nothing up for the reply %p, and stores none', async (replyToId) => {
        await send({ replyToId });

        expect(tx.eventChatMessage.findFirst).not.toHaveBeenCalled();
        expect(insertedData()).toMatchObject({ replyToId: null });
      });
    });

    describe('an occurrence tag', () => {
      it("looks the occurrence up among this event's", async () => {
        await send({ occurrenceId: 'occurrence-1' });

        expect(tx.eventOccurrence.findUnique).toHaveBeenCalledTimes(1);
        expect(tx.eventOccurrence.findUnique).toHaveBeenCalledWith({
          where: { id: 'occurrence-1', eventId: 'event-1' },
          select: { id: true, label: true, startDate: true },
        });
      });

      // The tag is kept as the occurrence read when the message was sent, so
      // it outlives a change to the occurrence, and its removal (#1543).
      it("stores the occurrence's label and start date, and that the message is tagged", async () => {
        await send({ occurrenceId: 'occurrence-1' });

        expect(insertedData()).toMatchObject({
          occurrenceId: 'occurrence-1',
          occurrenceTagged: true,
          occurrenceLabel: 'Day 1',
          occurrenceStartDate: STARTS,
        });
      });

      it('tags a message with an occurrence that has no label and no start date yet', async () => {
        tx.eventOccurrence.findUnique.mockImplementation(
          step('tx: occurrence', { id: 'occurrence-2', label: null, startDate: null }),
        );

        await send({ occurrenceId: 'occurrence-2' });

        expect(insertedData()).toMatchObject({
          occurrenceId: 'occurrence-2',
          occurrenceTagged: true,
          occurrenceLabel: null,
          occurrenceStartDate: null,
        });
      });

      it('refuses one that is not an occurrence of this event with 400 EVENT_CHAT_OCCURRENCE_NOT_FOUND', async () => {
        tx.eventOccurrence.findUnique.mockImplementation(step('tx: occurrence', null));

        await expect(send({ occurrenceId: 'elsewhere' })).rejects.toMatchObject(
          refusal(Http.BadRequest, 'EVENT_CHAT_OCCURRENCE_NOT_FOUND'),
        );
        expect(order.slice(-2)).toEqual(['tx: occurrence', 'transaction ends']);
        nothingWritten();
      });

      it.each([[undefined], [null]])('looks nothing up for the occurrence %p, and tags nothing', async (id) => {
        await send({ occurrenceId: id });

        expect(tx.eventOccurrence.findUnique).not.toHaveBeenCalled();
        expect(insertedData()).toMatchObject({
          occurrenceId: null,
          occurrenceTagged: false,
          occurrenceLabel: null,
          occurrenceStartDate: null,
        });
      });
    });

    describe('the message written', () => {
      // Only its id is read back. The counter's lock is held until the
      // transaction ends, so reading the author and the message replied to
      // there would keep every other send to the event waiting on those reads.
      it('is inserted with the number the counter handed out, answering its id alone', async () => {
        reading('ana');

        await send(everything);

        expect(tx.eventChatMessage.create).toHaveBeenCalledTimes(1);
        expect(tx.eventChatMessage.create).toHaveBeenCalledWith({
          data: {
            eventId: 'event-1',
            authorId: 'user-1',
            sequence: 8,
            body: `${TEXT} <@ana> and @Bob`,
            mentionedUserIds: ['ana'],
            replyToId: 'message-0',
            clientRequestId: 'key-1',
            occurrenceId: 'occurrence-1',
            occurrenceTagged: true,
            occurrenceLabel: 'Day 1',
            occurrenceStartDate: STARTS,
          },
          select: { id: true },
        });
      });

      it('takes the number for this event', async () => {
        await send();

        const [, eventId] = tx.$queryRaw.mock.calls[3];

        expect(eventId).toBe('event-1');
      });

      it('stores text that had nothing to change as it was sent', async () => {
        const body = `**bold** and \`code\`\n\n- ${TEXT}`;

        await send({ body });

        expect(insertedData()).toMatchObject({ body });
      });

      // 4,000 characters is the limit on what is sent. What is stored may be
      // longer once it is written out again (#1545).
      it('stores a 4,000-character message whose stored text is longer', async () => {
        const body = `# Title\n\n${'a * b '.repeat(700)}`.slice(0, 4_000);
        const { body: stored } = realPrepareChatMarkdown(body).render(new Set());

        expect(body).toHaveLength(4_000);
        expect(stored.length).toBeGreaterThan(4_000);

        await expect(send({ body })).resolves.toMatchObject({ sequence: 8 });
        expect(insertedData()).toMatchObject({ body: stored });
      });

      // The sender has read up to their own message. The counter's lock is
      // held, so no message has a higher number, and no state is ahead of it.
      it("moves the caller's last read sequence to the message's number", async () => {
        tx.eventAttendee.findFirst.mockImplementation(step('tx: access', facts({ id: 'attendee-locked' })));

        await send();

        expect(tx.eventChatState.upsert).toHaveBeenCalledTimes(1);
        expect(tx.eventChatState.upsert).toHaveBeenCalledWith({
          where: { attendeeId: 'attendee-locked' },
          create: { attendeeId: 'attendee-locked', lastReadSequence: 8 },
          update: { lastReadSequence: 8 },
          select: { id: true },
        });
      });

      it('writes nothing outside the transaction', async () => {
        await send(everything);

        expect(db.eventChatMessage.create).not.toHaveBeenCalled();
        expect(db.eventChatState.upsert).not.toHaveBeenCalled();
        expect(db.$queryRaw).not.toHaveBeenCalled();
        expect(db.$executeRaw).not.toHaveBeenCalled();
      });
    });
  });

  describe('the answer', () => {
    it('is the message read by its id once the transaction has ended, as the view reads one', async () => {
      await send();

      expect(order.slice(-3)).toEqual(['transaction ends', 'emit', 'db: message']);
      expect(db.eventChatMessage.findUnique).toHaveBeenCalledWith({
        where: { id: 'message-8' },
        select: CHAT_MESSAGE_SELECT,
      });
      expect(tx.eventChatMessage.findUnique).not.toHaveBeenCalled();
    });

    it('is that message through the view', async () => {
      reading('ana');
      attendees = [named('ana', 'Ana B')];

      await expect(
        send({ body: `<@ana> ${TEXT}`, clientRequestId: 'key-1', occurrenceId: 'occurrence-1' }),
      ).resolves.toEqual({
        id: 'message-8',
        eventId: 'event-1',
        sequence: 8,
        revision: 1,
        body: `<@ana> ${TEXT}`,
        author: { id: 'user-1', username: 'uma', displayName: 'Uma', avatarUrl: null },
        replyTo: null,
        occurrence: { id: 'occurrence-1', label: 'Day 1', startDate: STARTS, removed: false },
        mentions: [{ userId: 'ana', username: 'ana', displayName: 'Ana B' }],
        reactions: [],
        clientRequestId: 'key-1',
        createdAt: SENT,
        editedAt: null,
        deletedAt: null,
      });

      expect(order.slice(-4)).toEqual(['transaction ends', 'emit', 'db: message', 'db: names']);
      expect(db.eventAttendee.findMany.mock.calls.at(-1)?.[0]?.where).toEqual({
        eventId: 'event-1',
        userId: { in: ['ana'] },
      });
    });

    // The read comes after the commit, so it shows what has happened to the
    // message since, as a repeat's answer does.
    it('is the message as it stands when it is read', async () => {
      written = row({ id: 'message-8', sequence: 8, body: null, deletedAt: DELETED });

      await expect(send()).resolves.toMatchObject({ id: 'message-8', body: null, deletedAt: DELETED });
    });

    // A reply to a message deleted since is allowed, and its answer carries
    // none of that message's text (#1545).
    it('carries none of the text of a deleted message it replies to', async () => {
      written = row({
        id: 'message-8',
        sequence: 8,
        body: 'a reply',
        replyTo: { id: 'message-0', sequence: 3, revision: 1, body: TEXT, deletedAt: DELETED, author: null },
      });

      const answer = await send({ replyToId: 'message-0', body: 'a reply' });

      expect(answer.replyTo).toEqual({
        id: 'message-0',
        sequence: 3,
        revision: 1,
        body: null,
        author: null,
        deletedAt: DELETED,
      });
      expect(JSON.stringify(answer)).not.toContain(TEXT);
    });

    it("carries the text and author of the message it replies to, read within the caller's ceiling", async () => {
      written = row({
        id: 'message-8',
        sequence: 8,
        body: 'a reply',
        replyTo: { id: 'message-0', sequence: 3, revision: 1, body: TEXT, deletedAt: null, author: AUTHOR },
      });

      const answer = await send({ replyToId: 'message-0', body: 'a reply' });

      expect(answer.replyTo).toMatchObject({ id: 'message-0', body: TEXT, author: { id: 'user-1' } });
      expect(order.slice(-4)).toEqual(['transaction ends', 'emit', 'db: message', 'db: parents']);
      expect(db.eventChatMessage.findMany).toHaveBeenCalledWith({
        where: { eventId: 'event-1', id: { in: ['message-0'] }, AND: [MOCK_RESOURCE_CONDITION] },
        select: { id: true },
      });
    });

    // The ability came to hide the message replied to after the reply was
    // sent: the answer keeps its id and place, and none of its text or author.
    it('carries no text and no author of a message it replies to that the caller does not read', async () => {
      unreadParents = new Set(['message-0']);
      written = row({
        id: 'message-8',
        sequence: 8,
        body: 'a reply',
        replyTo: { id: 'message-0', sequence: 3, revision: 1, body: TEXT, deletedAt: null, author: AUTHOR },
      });

      const answer = await send({ replyToId: 'message-0', body: 'a reply' });

      expect(answer.replyTo).toEqual({
        id: 'message-0',
        sequence: 3,
        revision: 1,
        body: null,
        author: null,
        deletedAt: null,
      });
      expect(JSON.stringify(answer)).not.toContain(TEXT);
    });

    it('reads no message replied to for an answer that replies to none', async () => {
      await send();

      expect(order).not.toContain('db: parents');
      expect(db.eventChatMessage.findMany).not.toHaveBeenCalled();
    });

    // Only a hard delete of the event removes a message's row, and it takes the
    // whole chat with it.
    it('is 404 EVENT_CHAT_NOT_FOUND when the message is gone by the time it is read', async () => {
      written = null;

      await expect(send()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
      // The message is written, so it is announced though it can't be answered.
      expect(order.slice(-3)).toEqual(['transaction ends', 'emit', 'db: message']);
    });

    it('logs nothing for a message sent', async () => {
      await send({ clientRequestId: 'key-1' });

      expect(logged).toEqual([]);
    });
  });

  // What the live topic publishes a new message from (#1546). A repeat that
  // wrote nothing is announced by no one, as asserted beside each above.
  describe('the notifications its author reads past (#1551)', () => {
    /** The `where` of each marking, which is made outside the transaction. */
    const marked = () => db.notification.updateMany.mock.calls.map(([args]) => args?.where);

    const passed = (after: number, through: number) =>
      expect.objectContaining({
        userId: 'user-1',
        AND: [
          { payload: { path: ['eventId'], equals: 'event-1' } },
          { payload: { path: ['chatMessageSequence'], gt: after } },
          { payload: { path: ['chatMessageSequence'], lte: through } },
        ],
      });

    beforeEach(() => {
      tx.eventChatState.findUnique.mockImplementation(step('tx: read position', { lastReadSequence: 5 }));
      db.notification.updateMany.mockImplementation(step('db: mark read', { count: 1 }));
    });

    it("marks from the author's read position to the new message's number, after the commit", async () => {
      await send();

      expect(marked()).toEqual([passed(5, 8)]);
      expect(tx.notification.updateMany).not.toHaveBeenCalled();
      expect(order.indexOf('db: mark read')).toBeGreaterThan(order.indexOf('transaction ends'));
      expect(tx.eventChatState.findUnique).toHaveBeenCalledWith({
        where: { attendeeId: 'attendee-1' },
        select: { lastReadSequence: true },
      });
    });

    // Every other send to the event waits on the counter's lock, so nothing is
    // read under it.
    it('reads that position before the chat counter is locked', async () => {
      await send();

      expect(order.indexOf('tx: read position')).toBeGreaterThan(-1);
      expect(order.indexOf('tx: read position')).toBeLessThan(order.indexOf('tx: counter'));
    });

    it('marks from the first message for an author who has no chat state', async () => {
      tx.eventChatState.findUnique.mockResolvedValue(null);

      await send();

      expect(marked()).toEqual([passed(0, 8)]);
    });

    it('marks nothing for a send repeated with its key', async () => {
      keyed = [row({ clientRequestId: 'key-1' })];

      await send({ clientRequestId: 'key-1' });

      expect(marked()).toEqual([]);
    });

    it('answers the message though the marking fails, logging it by ids alone', async () => {
      db.notification.updateMany.mockRejectedValue(new Error('connection lost'));

      await expect(send()).resolves.toMatchObject({ id: 'message-8' });
      expect(logged).toContain('Failed to mark chat notifications read eventId=event-1 userId=user-1: connection lost');
    });
  });

  describe('the domain event (#1546)', () => {
    it('is emitted once, with the ids, the sequence and no deletion', async () => {
      await send({ clientRequestId: 'key-1' });

      expect(emitter.emit).toHaveBeenCalledTimes(1);
      const [name, event] = emitter.emit.mock.calls[0];

      expect(name).toBe('event.chat.message_sent');
      expect(event).toBeInstanceOf(ChatMessageSentEvent);
      expect(event.before).toBeNull();
      expect(event.after).toStrictEqual({
        id: 'message-8',
        eventId: 'event-1',
        authorId: 'user-1',
        sequence: 8,
        deletedAt: null,
      });
      expect(event.subjectId).toBe('message-8');
    });

    it('is not emitted when the transaction fails', async () => {
      const failure = new Error('the write failed');
      tx.eventChatState.upsert.mockRejectedValue(failure);

      await expect(send()).rejects.toBe(failure);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('does not fail the send when a listener throws, logging which event was lost', async () => {
      emitter.emit.mockImplementation(() => {
        throw new Error('a listener broke');
      });

      await expect(send()).resolves.toMatchObject({ id: 'message-8' });
      expect(logged.map(textOf).join('\n')).toContain('event.chat.message_sent (message message-8)');
    });
  });
});

describe('ChatMessageService.history (#1545)', () => {
  let service: ChatMessageService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService & { currentActorCan: jest.Mock };

  /** The composer's own `compose`, called through, so what it was given is on record. */
  let compose: jest.SpyInstance;

  /** Every step in the order it ran. */
  let order: string[];

  /** What the page's read answers. */
  let found: ChatMessageRow[];

  /** The attendees the view names a page's mentions from. */
  let attendees: object[];

  /** Everything a history was refused with. */
  let thrown: unknown[];

  /**
   * The caller's ceiling on chat messages, which the ability service answers.
   * It stands for whatever the ability grants an attendee: an event-bound read.
   */
  const CEILING = { eventId: 'ceiling-event' };

  const history = (query: ListChatMessagesQueryDto = {}, actor: Actor | null = USER) => {
    const reading = service.history(actor, 'event-1', query);

    reading.catch((error: unknown) => thrown.push(error));

    return reading;
  };

  /** The `findMany` the page was read with. */
  const pageRead = () => {
    const args = db.eventChatMessage.findMany.mock.calls[0]?.[0];

    if (args === undefined) {
      throw new Error('The page was not read');
    }

    return args;
  };

  /** `count` rows, numbered from `from` upwards, as the read answers them. */
  const rowsFrom = (from: number, count: number): ChatMessageRow[] =>
    Array.from({ length: count }, (_unused, index) =>
      row({ id: `message-${from + index}`, sequence: from + index, body: `${TEXT} ${from + index}` }),
    );

  const refusal = (status: number, code: string) => ({ status, response: { statusCode: status, code } });

  const nothingRead = () => {
    expect(order).not.toContain('messages');
    expect(db.eventChatMessage.findMany).not.toHaveBeenCalled();
    expect(compose).not.toHaveBeenCalled();
    expect(abilityService.currentActorCan).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    order = [];
    thrown = [];
    found = [];
    attendees = [];
    prepare.mockClear();

    abilityService = Object.assign(createMockAbilityService(), {
      currentActorCan: jest.fn().mockImplementation(() => {
        order.push('can');

        return true;
      }),
    });
    abilityService.getCurrentResourceConditions.mockImplementation(() => {
      order.push('ceiling');

      return [CEILING];
    });

    const ctx = await createTestingModuleWithDb({
      providers: [
        ChatMessageService,
        // The REAL composer, over the mocked ability service, so the where
        // the read runs is the merge the composer makes.
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    });

    service = ctx.module.get(ChatMessageService);
    db = ctx.db;
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');

    const step = (name: string, answer: () => unknown) =>
      (async () => {
        order.push(name);

        return answer();
      }) as never;

    db.eventAttendee.findFirst.mockImplementation(step('access', () => facts()));
    db.eventAttendee.findMany.mockImplementation(step('names', () => attendees));
    db.eventChatMessage.findMany.mockImplementation(step('messages', () => found));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('who may read', () => {
    it.each(NON_USERS)('refuses %s with 403 EVENT_CHAT_USER_REQUIRED, reading nothing', async (_name, actor) => {
      await expect(history({}, actor)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_USER_REQUIRED'));
      expect(order).toEqual([]);
      nothingRead();
    });

    it("reads the caller's access to the event chat first, then asks the ability, then composes, then reads", async () => {
      await history();

      expect(order).toEqual(['access', 'can', 'ceiling', 'messages']);
      expect(db.eventAttendee.findFirst.mock.calls[0][0]?.where).toMatchObject({
        userId: 'user-1',
        eventId: 'event-1',
      });
    });

    it('answers a caller removed from the event 404 EVENT_CHAT_NOT_FOUND, composing and reading nothing', async () => {
      db.eventAttendee.findFirst.mockImplementation((async () => {
        order.push('access');

        return null;
      }) as never);

      await expect(history()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
      expect(order).toEqual(['access']);
      nothingRead();
    });

    it('answers a caller the chat is off for its refusal, composing and reading nothing', async () => {
      db.eventAttendee.findFirst.mockImplementation((async () => {
        order.push('access');

        return facts({ event: { cancelledAt: null, archivedAt: null, policy: CHAT_OFF } });
      }) as never);

      await expect(history()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_OFF'));
      expect(order).toEqual(['access']);
      nothingRead();
    });

    // Reading is not posting: a cancelled event is a chat to read still.
    it('serves a caller who may read but not post', async () => {
      db.eventAttendee.findFirst.mockImplementation((async () =>
        facts({ event: { cancelledAt: new Date(0), archivedAt: null, policy: null } })) as never);
      found = rowsFrom(1, 1);

      await expect(history()).resolves.toMatchObject({ messages: [{ id: 'message-1' }] });
    });

    // The access above reads the event's policy, the caller's RSVP and their
    // event role's read grant, all live. The ability reads the grants and direct
    // denials in the request's graph. A graph cached before the caller joined,
    // or a direct denial with no condition, leaves them apart: the ability
    // would answer 200 with an empty page, which a client reads as no messages.
    it("refuses 403 EVENT_CHAT_READ_NOT_ALLOWED a reader whose ability cannot read the event's chat messages, reading none", async () => {
      abilityService.currentActorCan.mockImplementation(() => {
        order.push('can');

        return false;
      });

      await expect(history()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_READ_NOT_ALLOWED'));
      expect(order).toEqual(['access', 'can']);
      expect(db.eventChatMessage.findMany).not.toHaveBeenCalled();
      expect(compose).not.toHaveBeenCalled();
    });

    it('asks the ability whether it reads a chat message of this event, as the matcher takes one', async () => {
      await history();

      expect(abilityService.currentActorCan).toHaveBeenCalledTimes(1);
      expect(abilityService.currentActorCan).toHaveBeenCalledWith(Action.read, ResourceType.EventChatMessage, {
        eventId: 'event-1',
      });
    });

    it('reads on the service client, in no transaction', async () => {
      await history();

      expect(db.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('the scope', () => {
    it("composes the where by the ability's chat message read, with the event as its intrinsic scope", async () => {
      await history();

      expect(compose).toHaveBeenCalledTimes(1);
      expect(compose).toHaveBeenCalledWith(ResourceType.EventChatMessage, Action.read, { eventId: 'event-1' });
      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventChatMessage,
        Action.read,
      );
    });

    it("reads the event's messages within the caller's ceiling, and no other", async () => {
      await history();

      expect(pageRead().where).toEqual({ eventId: 'event-1', AND: [CEILING] });
    });

    // The composer gives a deny-all ceiling when no grant reads the chat, or a
    // denial with no condition takes every one away. It is the where's to keep: the read
    // answers nothing, and the ability check above is what tells a client why.
    it('passes a deny-all ceiling through to the read', async () => {
      abilityService.getCurrentResourceConditions.mockReturnValue([{ OR: [] }]);

      await history();

      expect(pageRead().where).toEqual({ eventId: 'event-1', AND: [{ OR: [] }] });
    });

    it('keeps the event and the ceiling beside a cursor and an occurrence', async () => {
      await history({ before: 10, occurrenceId: 'occurrence-1' });

      expect(pageRead().where).toEqual({
        eventId: 'event-1',
        sequence: { lt: 10 },
        occurrenceId: 'occurrence-1',
        AND: [CEILING],
      });
    });
  });

  describe('the order', () => {
    it('reads the newest first with no cursor, and names no sequence', async () => {
      await history();

      expect(pageRead().orderBy).toEqual({ sequence: 'desc' });
      expect(pageRead().where).not.toHaveProperty('sequence');
    });

    it('reads before a sequence: below it, newest first', async () => {
      await history({ before: 10 });

      expect(pageRead().where).toMatchObject({ sequence: { lt: 10 } });
      expect(pageRead().orderBy).toEqual({ sequence: 'desc' });
    });

    it('reads after a sequence: above it, oldest first', async () => {
      await history({ after: 10 });

      expect(pageRead().where).toMatchObject({ sequence: { gt: 10 } });
      expect(pageRead().orderBy).toEqual({ sequence: 'asc' });
    });

    // 0 is a cursor, not no cursor: a page after it starts at the first
    // message, and is read oldest first.
    it('starts at the first message after 0, oldest first', async () => {
      await history({ after: 0 });

      expect(pageRead().where).toMatchObject({ sequence: { gt: 0 } });
      expect(pageRead().orderBy).toEqual({ sequence: 'asc' });
    });

    it('answers the messages in the order they were read, not sorted again', async () => {
      found = rowsFrom(1, 3).reverse();

      const page = await history();

      expect(page.messages.map(({ sequence }) => sequence)).toEqual([3, 2, 1]);

      found = rowsFrom(4, 3);

      const next = await history({ after: 3 });

      expect(next.messages.map(({ sequence }) => sequence)).toEqual([4, 5, 6]);
    });

    it('pages by the sequence alone, with no offset', async () => {
      await history({ before: 10, limit: 5 });

      expect(Object.keys(pageRead()).sort()).toEqual(['orderBy', 'select', 'take', 'where']);
    });

    it.each([
      ['before and after', { before: 10, after: 5 }],
      ['before and an after of 0', { before: 10, after: 0 }],
    ])('refuses %s with 400 EVENT_CHAT_CURSOR_CONFLICT, before anything is read', async (_name, query) => {
      await expect(history(query)).rejects.toMatchObject(refusal(Http.BadRequest, 'EVENT_CHAT_CURSOR_CONFLICT'));
      expect(order).toEqual([]);
      nothingRead();
    });

    it('refuses both cursors from a non-user as the conflict, which says nothing of the chat', async () => {
      await expect(history({ before: 10, after: 5 }, null)).rejects.toMatchObject(
        refusal(Http.BadRequest, 'EVENT_CHAT_CURSOR_CONFLICT'),
      );
      expect(order).toEqual([]);
    });
  });

  describe('the cut', () => {
    it('reads 25 and one more by default, and answers a limit of 25', async () => {
      found = rowsFrom(1, 3);

      await expect(history()).resolves.toMatchObject({ pagination: { hasMore: false, limit: 25 } });
      expect(pageRead().take).toBe(26);
    });

    it.each([
      [1, 2],
      [30, 31],
      [100, 101],
    ])('reads one more than a limit of %i: %i', async (limit, take) => {
      await history({ limit });

      expect(pageRead().take).toBe(take);
    });

    it('cuts the extra row, and says there is more', async () => {
      found = rowsFrom(1, 4);

      const page = await history({ limit: 3 });

      expect(page.messages.map(({ id }) => id)).toEqual(['message-1', 'message-2', 'message-3']);
      expect(page.pagination).toEqual({ hasMore: true, limit: 3 });
    });

    it('says there is no more when the read fills the page exactly', async () => {
      found = rowsFrom(1, 3);

      const page = await history({ limit: 3 });

      expect(page.messages).toHaveLength(3);
      expect(page.pagination).toEqual({ hasMore: false, limit: 3 });
    });

    it('answers a short page, and an empty one, as the last', async () => {
      found = rowsFrom(1, 2);

      await expect(history({ limit: 3 })).resolves.toMatchObject({ pagination: { hasMore: false, limit: 3 } });

      found = [];

      await expect(history({ limit: 3 })).resolves.toEqual({
        messages: [],
        pagination: { hasMore: false, limit: 3 },
      });
    });

    it('cuts the same way reading after a cursor', async () => {
      found = rowsFrom(11, 4);

      const page = await history({ after: 10, limit: 3 });

      expect(page.messages.map(({ sequence }) => sequence)).toEqual([11, 12, 13]);
      expect(page.pagination.hasMore).toBe(true);
    });
  });

  describe('the occurrence tag', () => {
    it('filters by the tag, within the event', async () => {
      await history({ occurrenceId: 'occurrence-1' });

      expect(pageRead().where).toEqual({ eventId: 'event-1', occurrenceId: 'occurrence-1', AND: [CEILING] });
    });

    it('names no tag when none is asked for', async () => {
      await history();

      expect(pageRead().where).not.toHaveProperty('occurrenceId');
    });

    // An occurrence of another event tags no message of this one, so the page
    // is empty, as it is for an id that never was. Nothing is looked up that
    // would tell the two apart.
    it("answers another event's occurrence an empty page, not an error, and looks nothing up", async () => {
      found = [];

      await expect(history({ occurrenceId: 'occurrence-of-another-event' })).resolves.toEqual({
        messages: [],
        pagination: { hasMore: false, limit: 25 },
      });

      expect(pageRead().where).toMatchObject({ eventId: 'event-1', occurrenceId: 'occurrence-of-another-event' });
      expect(db.eventOccurrence.findUnique).not.toHaveBeenCalled();
      expect(db.eventOccurrence.findFirst).not.toHaveBeenCalled();
      expect(db.eventOccurrence.findMany).not.toHaveBeenCalled();
    });
  });

  describe('the messages', () => {
    it('reads each with the view select', async () => {
      await history();

      expect(pageRead().select).toBe(CHAT_MESSAGE_SELECT);
    });

    it('serves a deleted message as a placeholder in its place, with none of its text', async () => {
      found = [
        row({ id: 'message-3', sequence: 3 }),
        row({ id: 'message-2', sequence: 2, body: TEXT, deletedAt: DELETED }),
        row({ id: 'message-1', sequence: 1 }),
      ];

      const page = await history();

      expect(page.messages.map(({ sequence }) => sequence)).toEqual([3, 2, 1]);
      expect(page.messages[1]).toMatchObject({ id: 'message-2', body: null, deletedAt: DELETED, mentions: [] });
      expect(JSON.stringify(page.messages[1])).not.toContain(TEXT);
    });

    it("names a page's mentions in one read, as the view does", async () => {
      found = [
        row({ sequence: 2, body: '<@ana> hello', mentionedUserIds: ['ana'] }),
        row({ id: 'message-1', sequence: 1, body: '<@ana> again', mentionedUserIds: ['ana'] }),
      ];
      attendees = [named('ana', 'Ana B')];

      const page = await history();

      expect(page.messages.map(({ mentions }) => mentions)).toEqual([
        [{ userId: 'ana', username: 'ana', displayName: 'Ana B' }],
        [{ userId: 'ana', username: 'ana', displayName: 'Ana B' }],
      ]);
      expect(order).toEqual(['access', 'can', 'ceiling', 'messages', 'names']);
      expect(db.eventAttendee.findMany).toHaveBeenCalledTimes(1);
      // The ids are the stored ones: no text is read as Markdown (#1954).
      expect(prepare).not.toHaveBeenCalled();
    });

    // A denial pinned to one message leaves it off the page, and out of every
    // reply to it on the page too: the reply keeps its id and place, and none
    // of its text or author (#1545). Its replies are read in one query,
    // within the same ceiling as the page.
    it('serves a message replied to that the ceiling hides with no text and no author', async () => {
      const parent = (id: string, sequence: number) => ({
        id,
        sequence,
        revision: 1,
        body: TEXT,
        deletedAt: null,
        author: AUTHOR,
      });
      found = [
        row({ id: 'message-9', sequence: 9, replyTo: parent('message-2', 2) }),
        row({ id: 'message-8', sequence: 8, replyTo: parent('message-1', 1) }),
        row({ id: 'message-7', sequence: 7, replyTo: parent('message-2', 2) }),
      ];
      db.eventChatMessage.findMany
        .mockImplementationOnce((async () => {
          order.push('messages');

          return found;
        }) as never)
        .mockImplementationOnce((async () => {
          order.push('parents');

          return [{ id: 'message-1' }];
        }) as never);

      const page = await history();

      expect(page.messages.map(({ replyTo }) => replyTo)).toEqual([
        { id: 'message-2', sequence: 2, revision: 1, body: null, author: null, deletedAt: null },
        expect.objectContaining({ id: 'message-1', body: TEXT, author: expect.objectContaining({ id: 'user-1' }) }),
        { id: 'message-2', sequence: 2, revision: 1, body: null, author: null, deletedAt: null },
      ]);
      expect(order).toEqual(['access', 'can', 'ceiling', 'messages', 'ceiling', 'parents']);
      expect(db.eventChatMessage.findMany).toHaveBeenLastCalledWith({
        where: { eventId: 'event-1', id: { in: ['message-2', 'message-1'] }, AND: [CEILING] },
        select: { id: true },
      });
    });

    it('reads no message replied to for a page that replies to none', async () => {
      found = [row({ id: 'message-1', sequence: 1 })];

      await history();

      expect(db.eventChatMessage.findMany).toHaveBeenCalledTimes(1);
    });
  });
});

describe('ChatMessageService.forEveryReader (#1546)', () => {
  let service: ChatMessageService;
  let db: MockDatabaseService;
  let ability: MockAbilityService;

  beforeEach(async () => {
    ability = createMockAbilityService();
    const ctx = await createTestingModuleWithDb({
      providers: [
        ChatMessageService,
        ScopeComposer,
        { provide: AbilityService, useValue: ability },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    });

    service = ctx.module.get(ChatMessageService);
    db = ctx.db;
    db.eventAttendee.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // The listener runs with the sender's ability, which says nothing of what
  // the subscribers read, so nothing is clipped for it.
  it('serves the message of this event, its quote included, asking no ability', async () => {
    const parent = {
      id: 'message-0',
      sequence: 6,
      revision: 2,
      body: 'what they said',
      deletedAt: null,
      author: AUTHOR,
    };
    db.eventChatMessage.findFirst.mockResolvedValue(row({ replyTo: parent }) as never);

    await expect(service.forEveryReader('event-1', 'message-1')).resolves.toMatchObject({
      id: 'message-1',
      revision: 1,
      body: TEXT,
      replyTo: { id: 'message-0', revision: 2, body: 'what they said' },
    });
    expect(db.eventChatMessage.findFirst.mock.calls).toEqual([
      [{ where: { id: 'message-1', eventId: 'event-1' }, select: CHAT_MESSAGE_SELECT }],
    ]);
    expect(ability.getCurrentResourceConditions).not.toHaveBeenCalled();
  });

  it('serves a message deleted since as its placeholder', async () => {
    db.eventChatMessage.findFirst.mockResolvedValue(row({ deletedAt: DELETED, revision: 2 }) as never);

    await expect(service.forEveryReader('event-1', 'message-1')).resolves.toMatchObject({
      body: null,
      revision: 2,
      deletedAt: DELETED,
    });
  });

  it('answers null for a message the event does not have', async () => {
    db.eventChatMessage.findFirst.mockResolvedValue(null as never);

    await expect(service.forEveryReader('event-1', 'message-1')).resolves.toBeNull();
  });
});

// The live topic admits only who reads the whole chat, since a frame goes to
// every subscriber (#1546).
describe('ChatMessageService.isWholeChatReadable (#1546)', () => {
  let service: ChatMessageService;
  let db: MockDatabaseService;
  let can: jest.Mock;

  /** The conditions the ability's rules on reading a chat message carry, an allow for each event and then any denials. */
  let rules: { conditions: object; inverted?: boolean }[];

  /** The counts: every message of the chat, then those the ceiling reads. */
  let counts: [number, number];

  beforeEach(async () => {
    counts = [0, 0];
    rules = [{ conditions: { eventId: 'event-1' } }, { conditions: { id: 'message-1' }, inverted: true }];
    can = jest.fn().mockReturnValue(true);
    const readsChat = { action: Action.read, subject: ResourceType.EventChatMessage };
    const abilityService = Object.assign(createMockAbilityService(), {
      currentActorCan: can,
      // The carve-out every user's ability holds comes first, as the factory builds it.
      getCurrentAbilities: () => [
        createPrismaAbility<AppAbility>([
          { action: Action.manage, subject: ResourceType.EventChatMessage, inverted: true },
          ...rules.map((rule) => ({ ...readsChat, ...rule })),
        ]),
      ],
    });

    const ctx = await createTestingModuleWithDb({
      providers: [
        ChatMessageService,
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    });

    service = ctx.module.get(ChatMessageService);
    db = ctx.db;
    db.eventChatMessage.count.mockImplementation((async ({ where }: { where: object }) =>
      'AND' in where ? counts[1] : counts[0]) as never);
    db.$transaction.mockImplementation((async (queries: Promise<unknown>[]) => Promise.all(queries)) as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // A message not written yet has no id, so an allow pinned to one message
  // can't stand for the chat.
  it('asks the ability for a message of this event that has no id, and reads nothing when refused', async () => {
    can.mockReturnValue(false);

    await expect(service.isWholeChatReadable('event-1')).resolves.toBe(false);
    expect(can).toHaveBeenCalledWith(Action.read, ResourceType.EventChatMessage, { id: '', eventId: 'event-1' });
    expect(db.eventChatMessage.count).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  // Every subscriber without a direct permission, so a re-check of a long chat
  // with many subscribers counts nothing.
  it('counts nothing when no rule looks past the event', async () => {
    rules = [{ conditions: { eventId: 'event-1' } }, { conditions: { eventId: 'event-2' } }];

    await expect(service.isWholeChatReadable('event-1')).resolves.toBe(true);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['pins a message', { id: 'message-1' }],
    ['names more than the event', { eventId: 'event-1', authorId: 'user-2' }],
    ['nests what it names', { OR: [{ id: 'message-1' }] }],
  ])('counts the chat when a denial %s', async (_name, conditions) => {
    rules = [{ conditions: { eventId: 'event-1' } }, { conditions, inverted: true }];
    counts = [3, 2];

    await expect(service.isWholeChatReadable('event-1')).resolves.toBe(false);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it.each<[string, [number, number], boolean]>([
    ['hides one message of the chat', [3, 2], false],
    ['reads every message', [3, 3], true],
    ['has none to hide', [0, 0], true],
  ])('answers whether the ceiling %s', async (_name, found, expected) => {
    counts = found;

    await expect(service.isWholeChatReadable('event-1')).resolves.toBe(expected);
  });

  it('counts the chat and what the ceiling reads of it, from one snapshot', async () => {
    await service.isWholeChatReadable('event-1');

    expect(db.eventChatMessage.count.mock.calls).toEqual([
      [{ where: { eventId: 'event-1' } }],
      [{ where: { eventId: 'event-1', AND: [MOCK_RESOURCE_CONDITION] } }],
    ]);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.$transaction.mock.calls[0]).toEqual([expect.any(Array), { isolationLevel: 'RepeatableRead' }]);
  });
});

describe('ChatMessageService.edit and remove (#1545)', () => {
  let service: ChatMessageService;

  /** The service's own client: what runs on it runs outside any transaction. */
  let db: MockDatabaseService;

  /** The client the transaction is handed. */
  let tx: MockDatabaseService;

  /** Every step in the order it ran: the mocks count their calls apart. */
  let order: string[];

  /** Everything handed to the logger, at any level. */
  let logged: unknown[];

  /** Everything a call was refused with. */
  let thrown: unknown[];

  /** The message as it is found before the transaction. Null when there is none. */
  let foundBefore: StoredMessage | null;

  /** The message as it is found under the locks. Null when there is none. */
  let foundUnderLock: StoredMessage | null;

  /** How many rows the guarded write changes: none once another write has deleted the message. */
  let changed: number;

  /** The message as an edit reads it again after its write changed nothing. */
  let foundAfterWrite: StoredMessage | null;

  /** The message as the read after the commit finds it. */
  let answered: ChatMessageRow | null;

  /** What the commit throws, where it fails. */
  let commitError: Error | undefined;

  /** Who of the mentioned reads the chat when the text is rendered, before the transaction. */
  let readersBefore: object[];

  /** Who of the mentioned reads the chat once the locks are held. */
  let readersUnderLock: object[];

  let emitter: { emit: jest.Mock; emitAsync: jest.Mock };

  /** What an edit or a delete reads of a message's row. */
  type StoredMessage = Pick<ChatMessageRow, 'body' | 'deletedAt' | 'eventId' | 'id' | 'sequence'> & {
    readonly authorId: string | null;
  };

  const OLD = 'lorem ipsum';
  const NOW = new Date('2026-11-26T13:00:00.000Z');

  const EDIT_OWN = { permission: { slug: 'update:event_chat_message:own' } };
  const DELETE_OWN = { permission: { slug: 'delete:event_chat_message:own' } };
  const MODERATE = { permission: { slug: 'delete:event_chat_message' } };

  /** An event role holding `permissions`. */
  const role = (name: string, ...permissions: object[]) => ({ role: { role: { name, permissions } } });

  const PARTICIPANT = role(SystemRole.EventParticipant, READ, POST, EDIT_OWN, DELETE_OWN);
  const EVENT_MODERATOR = role(SystemRole.EventModerator, READ, POST, EDIT_OWN, DELETE_OWN, MODERATE);

  /** The same access before the transaction and under its locks. */
  const access = (...overrides: object[]) => {
    const row = facts(Object.assign({}, PARTICIPANT, ...overrides));

    db.eventAttendee.findFirst.mockImplementation(step('db: access', () => row));
    tx.eventAttendee.findFirst.mockImplementation(step('tx: access', () => row));
  };

  const accessUnderLock = (...overrides: object[]) =>
    tx.eventAttendee.findFirst.mockImplementation(
      step('tx: access', () => facts(Object.assign({}, PARTICIPANT, ...overrides))),
    );

  /** A message as an edit or a delete finds it: the caller's own, unless it says otherwise. */
  const message = (overrides: Partial<StoredMessage> = {}): StoredMessage => ({
    id: 'message-1',
    eventId: 'event-1',
    authorId: 'user-1',
    sequence: 7,
    body: OLD,
    deletedAt: null,
    ...overrides,
  });

  /** The same message before the transaction and under its locks. */
  const found = (stored: StoredMessage | null) => {
    foundBefore = stored;
    foundUnderLock = stored;
  };

  /** A mock's answer, read when it is asked, that also records the step. */
  const step = (name: string, answer: () => unknown) =>
    (async () => {
      order.push(name);

      return answer();
    }) as never;

  const recorded = <T>(running: Promise<T>): Promise<T> => {
    running.catch((error: unknown) => thrown.push(error));

    return running;
  };

  const edit = (body: string = TEXT, actor: Actor | null = USER) =>
    recorded(service.edit(actor, 'event-1', 'message-1', { body }));

  const remove = (actor: Actor | null = USER) => recorded(service.remove(actor, 'event-1', 'message-1'));

  const refusal = (status: number, code: string, fields: object = {}) => ({
    status,
    response: { statusCode: status, code, ...fields },
  });

  const nothingWritten = () => {
    for (const client of [db, tx]) {
      expect(client.eventChatMessage.update).not.toHaveBeenCalled();
      expect(client.eventChatMessage.updateMany).not.toHaveBeenCalled();
      expect(client.eventChatMessage.delete).not.toHaveBeenCalled();
      expect(client.eventChatMessage.deleteMany).not.toHaveBeenCalled();
      expect(client.eventChatReaction.deleteMany).not.toHaveBeenCalled();
      expect(client.$executeRaw).not.toHaveBeenCalled();
    }
  };

  const nothingEmitted = () => {
    expect(emitter.emit).not.toHaveBeenCalled();
    expect(emitter.emitAsync).not.toHaveBeenCalled();
  };

  const LOCKS = ['tx: lock user', 'tx: lock event', 'tx: lock attendee', 'tx: access'];

  beforeEach(async () => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });

    order = [];
    logged = [];
    thrown = [];
    changed = 1;
    foundAfterWrite = message({ body: null, deletedAt: DELETED });
    answered = row();
    commitError = undefined;
    readersBefore = [];
    readersUnderLock = [];
    found(message());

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

    prepare.mockReset();
    prepare.mockImplementation((markdown) => {
      order.push('parse');
      const prepared = realPrepareChatMarkdown(markdown);

      return {
        mentionIds: prepared.mentionIds,
        render: (readers) => {
          order.push('render');

          return prepared.render(readers);
        },
      };
    });

    const { module, db: moduleDb } = await createTestingModuleWithDb({
      providers: [
        ChatMessageService,
        ScopeComposer,
        { provide: AbilityService, useValue: createMockAbilityService() },
        { provide: EventEmitter2, useValue: emitter },
      ],
    });

    service = module.get(ChatMessageService);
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

    db.eventAttendee.findMany.mockImplementation((async ({ select }: { select: object }) => {
      const isReadersRead = 'status' in select;
      order.push(isReadersRead ? 'db: readers' : 'db: names');

      return isReadersRead ? readersBefore : [];
    }) as never);
    tx.eventAttendee.findMany.mockImplementation(step('tx: readers', () => readersUnderLock));

    // Two reads share this mock: the one the edit is judged by, within the
    // event, and the view's, by id alone once the transaction has ended.
    db.eventChatMessage.findUnique.mockImplementation((async ({ where }: { where: object }) => {
      const isJudged = 'eventId' in where;
      order.push(isJudged ? 'db: message' : 'db: answer');

      return isJudged ? foundBefore : answered;
    }) as never);
    // Two reads share this mock too: the one the edit is judged by under the
    // locks, and the one that asks why its write changed nothing.
    tx.eventChatMessage.findUnique.mockImplementation((async ({ select }: { select: object }) => {
      const isReread = Object.keys(select).join() === 'deletedAt';
      order.push(isReread ? 'tx: reread' : 'tx: message');

      return isReread ? foundAfterWrite : foundUnderLock;
    }) as never);
    tx.eventChatMessage.updateMany.mockImplementation(step('tx: write', () => ({ count: changed })));
    tx.eventChatReaction.deleteMany.mockImplementation(step('tx: erase reactions', () => ({ count: 0 })));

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

      throw new Error(`A statement an edit or a delete should not run: ${statement}`);
    }) as never);
  });

  afterEach(() => {
    // Nothing logs or emits a message's text, and no refusal carries it.
    for (const text of [TEXT, OLD]) {
      expect(logged.map(textOf).join('\n')).not.toContain(text);
      expect(thrown.map(textOf).join('\n')).not.toContain(text);
      expect(emitter.emit.mock.calls.map(textOf).join('\n')).not.toContain(text);
    }

    expect(emitter.emitAsync).not.toHaveBeenCalled();

    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe.each<[string, (actor?: Actor | null) => Promise<unknown>]>([
    ['an edit', (actor) => edit(TEXT, actor)],
    ['a delete', (actor) => remove(actor)],
  ])('%s', (_name, ask) => {
    it.each(NON_USERS)('refuses %s with 403 EVENT_CHAT_USER_REQUIRED, reading nothing', async (_actorName, actor) => {
      await expect(ask(actor)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_USER_REQUIRED'));
      expect(order).toEqual([]);
      nothingWritten();
    });

    it('answers a removed author 404 EVENT_CHAT_NOT_FOUND, locking and parsing nothing', async () => {
      db.eventAttendee.findFirst.mockImplementation(step('db: access', () => null));

      await expect(ask()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
      expect(order).toEqual(['db: access']);
      nothingWritten();
    });

    it('answers a caller the chat is off for its refusal, looking no message up', async () => {
      access({ event: { cancelledAt: null, archivedAt: null, policy: CHAT_OFF } });

      await expect(ask()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_OFF'));
      expect(order).toEqual(['db: access']);
      nothingWritten();
    });

    // Someone removed since the first read is refused under the lock, where
    // their removal and this write take turns.
    it('refuses a caller removed meanwhile with 404 EVENT_CHAT_NOT_FOUND, writing nothing', async () => {
      tx.eventAttendee.findFirst.mockImplementation(step('tx: access', () => null));

      await expect(ask()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
      expect(order.slice(-2)).toEqual(['tx: access', 'transaction ends']);
      nothingWritten();
      nothingEmitted();
    });

    it("locks the caller's rows for the event, as lockChatReader does", async () => {
      await ask();

      const locks = tx.$queryRaw.mock.calls.map(([query]) => (query as Prisma.Sql).values);

      expect(locks).toEqual([['user-1'], ['event-1'], ['event-1', 'user-1']]);
    });

    it('looks the message up in this event alone', async () => {
      await ask();

      expect(tx.eventChatMessage.findUnique).toHaveBeenCalledTimes(1);
      expect(tx.eventChatMessage.findUnique.mock.calls[0][0].where).toEqual({ id: 'message-1', eventId: 'event-1' });
    });

    // Another event's message is not found either: the event is in the where.
    it('answers a message not in this event chat 404 EVENT_CHAT_MESSAGE_NOT_FOUND, writing nothing', async () => {
      found(null);

      await expect(ask()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_MESSAGE_NOT_FOUND'));
      nothingWritten();
      nothingEmitted();
    });

    it('writes nothing outside the transaction, and takes no sequence', async () => {
      await ask();

      expect(db.eventChatMessage.updateMany).not.toHaveBeenCalled();
      expect(db.eventChatMessage.update).not.toHaveBeenCalled();
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(tx.eventChatState.upsert).not.toHaveBeenCalled();
      expect(tx.eventChatMessage.create).not.toHaveBeenCalled();
    });

    it('answers the message through the view, as it stands once the transaction has ended', async () => {
      answered = row({ body: TEXT, editedAt: EDITED });

      await expect(ask()).resolves.toEqual({
        id: 'message-1',
        eventId: 'event-1',
        sequence: 7,
        revision: 1,
        body: TEXT,
        author: { id: 'user-1', username: 'uma', displayName: 'Uma', avatarUrl: null },
        replyTo: null,
        occurrence: null,
        mentions: [],
        reactions: [],
        clientRequestId: null,
        createdAt: SENT,
        editedAt: EDITED,
        deletedAt: null,
      });
      expect(order.slice(-3)).toEqual(['transaction ends', 'emit', 'db: answer']);
      expect(db.eventChatMessage.findUnique).toHaveBeenLastCalledWith({
        where: { id: 'message-1' },
        select: CHAT_MESSAGE_SELECT,
      });
    });

    // The answer holds the message replied to to the caller's ceiling, as the
    // history does: one it hides keeps its id and place alone (#1545).
    it('answers a reply with no text and no author of a message it answers that the caller does not read', async () => {
      answered = row({
        replyTo: { id: 'message-0', sequence: 3, revision: 1, body: TEXT, deletedAt: null, author: AUTHOR },
      });
      db.eventChatMessage.findMany.mockResolvedValue([] as never);

      const answer = await ask();

      expect(answer).toMatchObject({
        replyTo: { id: 'message-0', sequence: 3, revision: 1, body: null, author: null, deletedAt: null },
      });
      expect(db.eventChatMessage.findMany).toHaveBeenCalledWith({
        where: { eventId: 'event-1', id: { in: ['message-0'] }, AND: [MOCK_RESOURCE_CONDITION] },
        select: { id: true },
      });
    });

    // Only a hard delete of the event removes a message's row.
    it('answers 404 EVENT_CHAT_NOT_FOUND when the message is gone by the time it is read', async () => {
      answered = null;

      await expect(ask()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
    });

    it('logs nothing', async () => {
      await ask();

      expect(logged).toEqual([]);
    });
  });

  describe('edit', () => {
    /** Text that mentions two users. */
    const MENTIONING = `${TEXT} <@ana|Ana B> and <@bob|Bob>`;

    /** The one `updateMany` the edit ran. */
    const write = () => {
      expect(tx.eventChatMessage.updateMany).toHaveBeenCalledTimes(1);

      return tx.eventChatMessage.updateMany.mock.calls[0][0];
    };

    // The row of the message is locked by the write alone, which is the last
    // thing the transaction does: nothing is parsed, rendered or read while
    // it is held.
    it('runs each step in order, the write last', async () => {
      await edit(MENTIONING);

      expect(order).toEqual([
        'db: access',
        'db: message',
        'parse',
        'db: readers',
        'render',
        'transaction opens',
        ...LOCKS,
        'tx: message',
        'tx: readers',
        'tx: write',
        'transaction ends',
        'emit',
        'db: answer',
      ]);
    });

    describe('the domain event (#1546)', () => {
      it('is emitted once the edit commits, with the same ids before and after', async () => {
        await edit();

        expect(order.slice(-3)).toEqual(['transaction ends', 'emit', 'db: answer']);
        expect(emitter.emit).toHaveBeenCalledTimes(1);
        const [name, event] = emitter.emit.mock.calls[0];
        const ids = { id: 'message-1', eventId: 'event-1', authorId: 'user-1', sequence: 7, deletedAt: null };

        expect(name).toBe('event.chat.message_edited');
        expect(event).toBeInstanceOf(ChatMessageEditedEvent);
        expect(event.before).toStrictEqual(ids);
        expect(event.after).toStrictEqual(ids);
        expect(event.subjectId).toBe('message-1');
      });

      it('is emitted though the message cannot be read back', async () => {
        answered = null;

        await expect(edit()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
        expect(emitter.emit).toHaveBeenCalledTimes(1);
      });

      it('is not emitted when the transaction fails to commit', async () => {
        commitError = new Error('the commit failed');

        await expect(edit()).rejects.toBe(commitError);
        nothingEmitted();
      });

      it('is not emitted for a message deleted while the write waited', async () => {
        changed = 0;

        await expect(edit()).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_MESSAGE_DELETED'));
        nothingEmitted();
      });

      it('does not fail the edit when a listener throws, logging which event was lost', async () => {
        emitter.emit.mockImplementation(() => {
          throw new Error('a listener broke');
        });

        await expect(edit()).resolves.toMatchObject({ id: 'message-1' });
        expect(logged.map(textOf).join('\n')).toContain('event.chat.message_edited (message message-1)');
      });
    });

    describe('the refusals', () => {
      const MUTED = { chatState: { hostMutedAt: new Date(0), hostMutedUntil: MUTED_UNTIL } };
      const NO_GRANT = role(SystemRole.EventParticipant, READ, POST, DELETE_OWN);

      const EDIT_REFUSALS: [string, string, object][] = [
        ...POST_REFUSALS.filter(([, code]) => code !== 'EVENT_CHAT_POST_NOT_ALLOWED'),
        [
          'an event role that may not post',
          'EVENT_CHAT_POST_NOT_ALLOWED',
          role(SystemRole.EventParticipant, READ, EDIT_OWN, DELETE_OWN),
        ],
        ['an event role without the edit-own grant', 'EVENT_CHAT_EDIT_NOT_ALLOWED', NO_GRANT],
      ];

      /** Everything that refuses an edit at once, taken away one by one in the order it is refused. */
      it('come in order: not found, not the author, deleted, then the edit', async () => {
        access(NO_GRANT);

        found(null);
        await expect(edit()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_MESSAGE_NOT_FOUND'));

        found(message({ authorId: 'user-2', body: null, deletedAt: DELETED }));
        await expect(edit()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_NOT_AUTHOR'));

        found(message({ body: null, deletedAt: DELETED }));
        await expect(edit()).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_MESSAGE_DELETED'));

        found(message());
        await expect(edit()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_EDIT_NOT_ALLOWED'));
      });

      it('come in the same order under the locks', async () => {
        accessUnderLock(NO_GRANT);

        foundUnderLock = null;
        await expect(edit()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_MESSAGE_NOT_FOUND'));

        foundUnderLock = message({ authorId: null, body: null, deletedAt: DELETED });
        await expect(edit()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_NOT_AUTHOR'));

        foundUnderLock = message({ body: null, deletedAt: DELETED });
        await expect(edit()).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_MESSAGE_DELETED'));

        foundUnderLock = message();
        await expect(edit()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_EDIT_NOT_ALLOWED'));

        nothingWritten();
      });

      it.each([
        ["another user's message", 'user-2', PARTICIPANT],
        ["another user's message, to an event moderator too", 'user-2', EVENT_MODERATOR],
        ["a message whose author's account is deleted, to an event moderator too", null, EVENT_MODERATOR],
      ])('refuse %s with 403 EVENT_CHAT_NOT_AUTHOR', async (_name, authorId, held) => {
        access(held);
        found(message({ authorId }));

        await expect(edit()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_NOT_AUTHOR'));
        nothingWritten();
      });

      // Refused from the plain read, so nothing is parsed and nothing locked
      // for an edit that was never allowed.
      it.each(EDIT_REFUSALS)('refuse an edit in %s with 403 %s, parsing nothing', async (_name, code, overrides) => {
        access(overrides);

        await expect(edit()).rejects.toMatchObject(refusal(Http.Forbidden, code));
        expect(order).toEqual(['db: access', 'db: message']);
        nothingWritten();
      });

      it.each(EDIT_REFUSALS)(
        'refuse an edit that %s refuses under the lock with 403 %s',
        async (_name, code, overrides) => {
          accessUnderLock(overrides);

          await expect(edit()).rejects.toMatchObject(refusal(Http.Forbidden, code));
          expect(order.slice(-3)).toEqual(['tx: access', 'tx: message', 'transaction ends']);
          nothingWritten();
        },
      );

      it('carry the end of a host mute', async () => {
        access(MUTED);

        await expect(edit()).rejects.toMatchObject(
          refusal(Http.Forbidden, 'EVENT_CHAT_MUTED', { mutedUntil: MUTED_UNTIL.toISOString() }),
        );
      });

      it('refuse an event moderator without the edit-own grant their own message', async () => {
        access(role(SystemRole.EventModerator, READ, POST, DELETE_OWN, MODERATE));

        await expect(edit()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_EDIT_NOT_ALLOWED'));
      });

      it('refuse 21 distinct mentions with 400 EVENT_CHAT_TOO_MANY_MENTIONS, looking nobody up and locking nothing', async () => {
        const body = Array.from({ length: 21 }, (_unused, index) => `<@user${index}>`).join(' ');

        await expect(edit(body)).rejects.toMatchObject(
          refusal(Http.BadRequest, 'EVENT_CHAT_TOO_MANY_MENTIONS', { max: 20 }),
        );
        expect(order).toEqual(['db: access', 'db: message', 'parse']);
      });

      it.each([[''], ['   '], ['![](https://example.com/a.png)']])(
        'refuse the empty message %j with 400 EVENT_CHAT_MESSAGE_EMPTY, locking nothing',
        async (body) => {
          await expect(edit(body)).rejects.toMatchObject(refusal(Http.BadRequest, 'EVENT_CHAT_MESSAGE_EMPTY'));
          expect(db.$transaction).not.toHaveBeenCalled();
          nothingWritten();
        },
      );
    });

    describe('the write', () => {
      // With a `limit`, Prisma would move the guard into a subquery, where it
      // is not checked again after a wait for another write.
      it("sets the text and when it was edited, guarded to the author's own message still there", async () => {
        await edit();

        expect(write()).toStrictEqual({
          where: { id: 'message-1', eventId: 'event-1', authorId: 'user-1', deletedAt: null, body: { not: TEXT } },
          data: { body: TEXT, mentionedUserIds: [], editedAt: NOW, revision: { increment: 1 } },
        });
      });

      // One write, so no read sees new text with the old ids (#1954).
      it('sets the mentioned ids with the text they were rendered with (#1954)', async () => {
        readersBefore = [reader('ana'), reader('bob')];
        readersUnderLock = [reader('ana'), reader('bob')];

        await edit('<@bob|Bob> and <@ana|Ana B>');

        expect(write().data).toEqual({
          body: '<@bob> and <@ana>',
          mentionedUserIds: ['bob', 'ana'],
          editedAt: NOW,
          revision: { increment: 1 },
        });
      });

      it('refuses a message deleted while the write waited with 409 EVENT_CHAT_MESSAGE_DELETED', async () => {
        changed = 0;

        await expect(edit()).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_MESSAGE_DELETED'));
        expect(order.slice(-3)).toEqual(['tx: write', 'tx: reread', 'transaction ends']);
      });

      // Both edits read the old text before either wrote. The second counts no
      // revision and announces nothing, as if it had come after (#1546).
      it('counts and announces nothing where another edit stored the same text while the write waited', async () => {
        changed = 0;
        foundAfterWrite = message({ body: TEXT });

        await expect(edit()).resolves.toMatchObject({ id: 'message-1' });
        expect(order.slice(-4)).toEqual(['tx: write', 'tx: reread', 'transaction ends', 'db: answer']);
        nothingEmitted();
      });

      it('lets an event moderator edit their own message', async () => {
        access(EVENT_MODERATOR);

        await edit();

        expect(write().data).toEqual({ body: TEXT, mentionedUserIds: [], editedAt: NOW, revision: { increment: 1 } });
      });

      it('writes the text as it renders, not as it was sent', async () => {
        readersBefore = [reader('ana')];
        readersUnderLock = [reader('ana')];

        await edit(MENTIONING);

        expect(write().data).toMatchObject({ body: `${TEXT} <@ana> and @Bob`, mentionedUserIds: ['ana'] });
        expect(order.filter((name) => name === 'render')).toHaveLength(1);
      });

      it('renders again under the locks when who reads the chat has changed, before the write', async () => {
        readersBefore = [reader('ana')];
        readersUnderLock = [reader('bob')];

        await edit(MENTIONING);

        expect(write().data).toMatchObject({ body: `${TEXT} @Ana B and <@bob>`, mentionedUserIds: ['bob'] });
        expect(order.slice(order.indexOf('tx: message'))).toEqual([
          'tx: message',
          'tx: readers',
          'render',
          'tx: write',
          'transaction ends',
          'emit',
          'db: answer',
        ]);
      });
    });

    describe('the text it would be stored as', () => {
      it('writes nothing, and answers the message', async () => {
        found(message({ body: TEXT }));

        await expect(edit(TEXT)).resolves.toMatchObject({ id: 'message-1', editedAt: null });
        expect(order).not.toContain('tx: write');
        nothingWritten();
        nothingEmitted();
      });

      // The rendered text is compared, not what was sent.
      it('writes nothing when what was sent renders as the stored text', async () => {
        found(message({ body: `${TEXT} @Ana B and @Bob` }));

        await edit(MENTIONING);

        nothingWritten();
      });

      // The text rendered before the transaction is the stored one, and the
      // text for those who read the chat now is not.
      it('is the text as it renders under the locks', async () => {
        readersBefore = [];
        readersUnderLock = [reader('ana')];
        found(message({ body: `${TEXT} @Ana B and @Bob` }));

        await edit(MENTIONING);

        expect(write().data).toMatchObject({ body: `${TEXT} <@ana> and @Bob` });
      });

      it('is compared under the locks, with the text another edit stored since', async () => {
        foundBefore = message({ body: TEXT });
        foundUnderLock = message({ body: OLD });

        await edit(TEXT);

        expect(write().data).toMatchObject({ body: TEXT });
      });

      it('writes nothing for a stored mention of a user who still reads the chat', async () => {
        readersBefore = [reader('bob')];
        readersUnderLock = [reader('bob')];
        found(message({ body: 'hello <@bob>' }));

        await edit('hello <@bob>');

        nothingWritten();
      });

      // The stored text keeps no label, so one sent back unchanged has none to
      // become once its user can no longer read the chat. A client that sends
      // the name the message's `mentions` gave keeps it.
      it.each([
        ['sent back unchanged, as the raw id', 'hello <@bob>', 'hello @bob'],
        ['sent back with a name, as the name', 'hello <@bob|Bob>', 'hello @Bob'],
      ])(
        'stores a mention of a user who no longer reads the chat, %s, and marks the message edited',
        async (_name, sent, stored) => {
          found(message({ body: 'hello <@bob>' }));

          await edit(sent);

          expect(write().data).toEqual({
            body: stored,
            mentionedUserIds: [],
            editedAt: NOW,
            revision: { increment: 1 },
          });
        },
      );

      it('is still refused for a message deleted since', async () => {
        foundBefore = message({ body: TEXT });
        foundUnderLock = message({ body: TEXT, deletedAt: DELETED });

        await expect(edit(TEXT)).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_MESSAGE_DELETED'));
        nothingWritten();
      });
    });
  });

  describe('remove', () => {
    // The record of who was told is the notification listener's, read once the
    // delete has committed. A list read here, before the write, can be stale
    // (#1551).
    it('neither reads nor writes who has been considered for a notification', async () => {
      await remove();

      expect(tx.eventChatMessage.updateMany).toHaveBeenCalledTimes(1);
      expect(
        JSON.stringify([tx.eventChatMessage.findUnique.mock.calls, tx.eventChatMessage.updateMany.mock.calls]),
      ).not.toContain('notifyConsideredUserIds');
      expect(tx.notification.deleteMany).not.toHaveBeenCalled();
    });

    /** The placeholder a deleted message is served as. */
    const placeholder = () => row({ body: null, deletedAt: NOW });

    const OTHERS: [string, string | null][] = [
      ["another user's message", 'user-2'],
      ["a message whose author's account is deleted", null],
    ];

    beforeEach(() => {
      answered = placeholder();
    });

    // The row of the message is locked by the write alone, the last thing the
    // transaction does. The event is emitted once it has committed, and before
    // the answer is read, which may fail.
    it("runs each step in order, for another user's message", async () => {
      access(EVENT_MODERATOR);
      found(message({ authorId: 'user-2' }));

      await remove();

      expect(order).toEqual([
        'db: access',
        'transaction opens',
        ...LOCKS,
        'tx: message',
        'tx: write',
        'tx: erase reactions',
        'transaction ends',
        'emit',
        'emit',
        'db: answer',
      ]);
    });

    describe('who may', () => {
      it('lets an author with the delete-own grant delete their message, answering the placeholder', async () => {
        await expect(remove()).resolves.toMatchObject({ id: 'message-1', body: null, deletedAt: NOW });
        expect(tx.eventChatMessage.updateMany).toHaveBeenCalledTimes(1);
      });

      it.each(OTHERS)('lets an event moderator delete %s', async (_name, authorId) => {
        access(EVENT_MODERATOR);
        found(message({ authorId }));

        await expect(remove()).resolves.toMatchObject({ body: null, deletedAt: NOW });
        expect(tx.eventChatMessage.updateMany).toHaveBeenCalledTimes(1);
      });

      it('lets an event moderator without the delete-own grant delete their own message', async () => {
        access(role(SystemRole.EventModerator, READ, POST, MODERATE));

        await remove();

        expect(tx.eventChatMessage.updateMany).toHaveBeenCalledTimes(1);
      });

      it.each(OTHERS)('refuses anyone else %s with 403 EVENT_CHAT_DELETE_NOT_ALLOWED', async (_name, authorId) => {
        found(message({ authorId }));

        await expect(remove()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_DELETE_NOT_ALLOWED'));
        nothingWritten();
        nothingEmitted();
      });

      it('refuses an author without the delete-own grant their message', async () => {
        access(role(SystemRole.EventParticipant, READ, POST, EDIT_OWN));

        await expect(remove()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_DELETE_NOT_ALLOWED'));
        nothingWritten();
      });

      // The access under the locks decides, not the one read before them.
      it('refuses an event moderator who lost the role meanwhile', async () => {
        access(EVENT_MODERATOR);
        accessUnderLock(PARTICIPANT);
        found(message({ authorId: 'user-2' }));

        await expect(remove()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_DELETE_NOT_ALLOWED'));
        nothingWritten();
        nothingEmitted();
      });

      // Taking back what one wrote needs no right to post (#1545).
      it.each<[string, object]>([
        ...POST_REFUSALS.filter(([, code]) => code !== 'EVENT_CHAT_POST_NOT_ALLOWED').map<[string, object]>(
          ([name, , overrides]) => [name, overrides],
        ),
        ['an event role that may not post', role(SystemRole.EventSpectator, READ, DELETE_OWN)],
      ])('works for an author in %s', async (_name, overrides) => {
        access(overrides);

        await remove();

        expect(tx.eventChatMessage.updateMany).toHaveBeenCalledTimes(1);
      });

      it('works for an event moderator in an event cancelled, archived and with the chat off', async () => {
        access(EVENT_MODERATOR, { event: { cancelledAt: new Date(0), archivedAt: new Date(0), policy: CHAT_OFF } });
        found(message({ authorId: 'user-2' }));

        await remove();

        expect(tx.eventChatMessage.updateMany).toHaveBeenCalledTimes(1);
      });
    });

    describe('the write', () => {
      it('erases the text and the mentioned ids (#1954) and sets when, guarded to a message still there', async () => {
        await remove();

        expect(tx.eventChatMessage.updateMany.mock.calls).toStrictEqual([
          [
            {
              where: { id: 'message-1', eventId: 'event-1', deletedAt: null },
              data: { body: null, mentionedUserIds: [], deletedAt: NOW, revision: { increment: 1 } },
            },
          ],
        ]);
      });

      // In the delete's own transaction, after the write that holds the
      // message's row, so no reaction can be added in between (#1548).
      it("erases the message's reactions (#1548)", async () => {
        await remove();

        expect(tx.eventChatReaction.deleteMany.mock.calls).toStrictEqual([[{ where: { messageId: 'message-1' } }]]);
        expect(order.indexOf('tx: write')).toBeLessThan(order.indexOf('tx: erase reactions'));
        expect(order.indexOf('tx: erase reactions')).toBeLessThan(order.indexOf('transaction ends'));
        expect(db.eventChatReaction.deleteMany).not.toHaveBeenCalled();
      });

      it('reads none of the text', async () => {
        await remove();

        expect(tx.eventChatMessage.findUnique.mock.calls[0][0].select).toEqual({
          id: true,
          eventId: true,
          authorId: true,
          sequence: true,
          deletedAt: true,
        });
        expect(prepare).not.toHaveBeenCalled();
      });
    });

    describe('a message already deleted', () => {
      beforeEach(() => {
        found(message({ body: null, deletedAt: DELETED }));
        answered = row({ body: null, deletedAt: DELETED });
      });

      it('answers its author the placeholder, writing and emitting nothing', async () => {
        await expect(remove()).resolves.toMatchObject({ id: 'message-1', body: null, deletedAt: DELETED });
        nothingWritten();
        nothingEmitted();
      });

      it.each(OTHERS)(
        'answers an event moderator the placeholder of %s, writing and emitting nothing',
        async (_name, authorId) => {
          access(EVENT_MODERATOR);
          found(message({ authorId, body: null, deletedAt: DELETED }));

          await expect(remove()).resolves.toMatchObject({ body: null, deletedAt: DELETED });
          nothingWritten();
          nothingEmitted();
        },
      );

      it.each(OTHERS)('refuses anyone else %s as it would one still there', async (_name, authorId) => {
        found(message({ authorId, body: null, deletedAt: DELETED }));

        await expect(remove()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_DELETE_NOT_ALLOWED'));
      });

      // Deleted by someone else while the write waited: theirs is the delete
      // that is audited.
      it('answers the placeholder and emits nothing when the write finds it deleted', async () => {
        access(EVENT_MODERATOR);
        found(message({ authorId: 'user-2' }));
        changed = 0;

        await expect(remove()).resolves.toMatchObject({ body: null, deletedAt: DELETED });
        expect(order).toContain('tx: write');
        expect(tx.eventChatReaction.deleteMany).not.toHaveBeenCalled();
        nothingEmitted();
      });
    });

    describe('the event', () => {
      const SNAPSHOT = { id: 'message-1', eventId: 'event-1', authorId: 'user-2', sequence: 7 };

      const emittedNames = (): string[] => emitter.emit.mock.calls.map(([name]) => name as string);

      /** The audited removal, which a delete of someone else's message emits first. */
      const emitted = (): [string, ChatMessageRemovedEvent] => {
        expect(emittedNames()).toEqual(['event.chat.message_removed', 'event.chat.message_deleted']);

        return emitter.emit.mock.calls[0];
      };

      it.each(OTHERS)('is emitted for %s, with the ids, the sequence and the deletion', async (_name, authorId) => {
        access(EVENT_MODERATOR);
        found(message({ authorId }));

        await remove();

        const [name, event] = emitted();

        expect(name).toBe('event.chat.message_removed');
        expect(event).toBeInstanceOf(ChatMessageRemovedEvent);
        expect(event.before).toStrictEqual({ ...SNAPSHOT, authorId, deletedAt: null });
        expect(event.after).toStrictEqual({ ...SNAPSHOT, authorId, deletedAt: NOW });
        expect(event.subjectId).toBe('message-1');

        // And for the live topic, whoever's message it was (#1546).
        const [, deletion] = emitter.emit.mock.calls[1];
        expect(deletion).toBeInstanceOf(ChatMessageDeletedEvent);
        expect(deletion.before).toStrictEqual({ ...SNAPSHOT, authorId, deletedAt: null });
        expect(deletion.after).toStrictEqual({ ...SNAPSHOT, authorId, deletedAt: NOW });
      });

      // The clock moves on while the caller's access is read, so when the
      // delete was asked for stands apart from when it was done.
      it('says when the delete was asked for and when it was done', async () => {
        access(EVENT_MODERATOR);
        found(message({ authorId: 'user-2' }));
        db.eventAttendee.findFirst.mockImplementation((async () => {
          jest.advanceTimersByTime(1_000);

          return facts(EVENT_MODERATOR);
        }) as never);

        await remove();

        const [, event] = emitted();

        expect(event.initiatedAt).toEqual(NOW);
        expect(event.after.deletedAt).toEqual(new Date(NOW.getTime() + 1_000));
        expect(event.occurredAt).toEqual(new Date(NOW.getTime() + 1_000));
      });

      // The read selects no text, and were a whole row to come back, the event
      // would keep none of it.
      it('holds no text, whatever the row holds', async () => {
        access(EVENT_MODERATOR);
        found(message({ authorId: 'user-2', body: TEXT }));

        await remove();

        const [, event] = emitted();

        expect(JSON.stringify(emitter.emit.mock.calls)).not.toContain(TEXT);
        expect(Object.keys(event.before).sort()).toEqual(['authorId', 'deletedAt', 'eventId', 'id', 'sequence']);
        expect(Object.keys(event.after).sort()).toEqual(['authorId', 'deletedAt', 'eventId', 'id', 'sequence']);
      });

      // An author taking their own message back is not moderation, so nothing
      // audited is emitted, and followers are still told (#1546).
      it.each([
        ['an author', PARTICIPANT],
        ['an event moderator', EVENT_MODERATOR],
      ])("emits only the deletion, not the removal, for %s's own message", async (_name, held) => {
        access(held);

        await remove();

        expect(tx.eventChatMessage.updateMany).toHaveBeenCalledTimes(1);
        expect(emittedNames()).toEqual(['event.chat.message_deleted']);
        expect(emitter.emit.mock.calls[0][1]).toBeInstanceOf(ChatMessageDeletedEvent);
      });

      // Nothing is announced that did not happen.
      it('is not emitted when the transaction fails to commit', async () => {
        access(EVENT_MODERATOR);
        found(message({ authorId: 'user-2' }));
        commitError = new Error('the commit failed');

        await expect(remove()).rejects.toBe(commitError);
        expect(order).toContain('tx: write');
        nothingEmitted();
      });

      // The delete has committed, so its audit entry is written whether or not
      // the answer can be.
      it('is emitted though the message cannot be read back', async () => {
        access(EVENT_MODERATOR);
        found(message({ authorId: 'user-2' }));
        answered = null;

        await expect(remove()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
        emitted();
      });

      // A listener that throws would be answered as a refusal of a delete that
      // has committed (#245).
      it('answers the placeholder though a listener throws, logging which event was lost', async () => {
        access(EVENT_MODERATOR);
        found(message({ authorId: 'user-2' }));
        emitter.emit.mockImplementation(() => {
          throw new Error('a listener broke');
        });

        await expect(remove()).resolves.toMatchObject({ body: null, deletedAt: NOW });
        expect(logged.map(textOf).join('\n')).toContain('event.chat.message_removed (message message-1)');
        expect(logged.map(textOf).join('\n')).toContain('event.chat.message_deleted (message message-1)');
      });
    });
  });
});
