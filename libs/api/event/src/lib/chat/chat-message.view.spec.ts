import type { Prisma } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { ATTENDEE_USER_AND_ROLE_INCLUDE } from '../constants/attendee-user-and-role.constant';
import type { ChatMessageRow } from './chat-message.view';
import { CHAT_MESSAGE_SELECT, toChatMessageDtos } from './chat-message.view';

// Every export of the Markdown library throws, so a view that reads any of a
// message's text as Markdown fails here (#1954).
jest.mock('@bge/content-format', () =>
  Object.fromEntries(
    Object.keys(jest.requireActual<typeof import('@bge/content-format')>('@bge/content-format')).map((name) => [
      name,
      jest.fn(() => {
        throw new Error(`The view read Markdown, through ${name}`);
      }),
    ]),
  ),
);

const SENT = new Date('2026-11-26T12:00:00.000Z');
const EDITED = new Date('2026-11-26T12:05:00.000Z');
const DELETED = new Date('2026-11-26T12:10:00.000Z');
const STARTS = new Date('2026-12-05T18:00:00.000Z');

/** Text no response may hold once its message is deleted. */
const ERASED = 'text that was deleted';

const ANA = {
  id: 'ana',
  username: 'ana',
  profile: { displayName: 'Ana B', avatarUrl: 'https://media.example/ana.png' },
};

const BO = { id: 'bo', username: 'bo', profile: null };

type ParentRow = NonNullable<ChatMessageRow['replyTo']>;

/** A chat message's row as the view's select reads it: Ana's, untagged, replying to nothing, unless overridden. */
const row = (overrides: Partial<ChatMessageRow> = {}): ChatMessageRow => ({
  id: 'message-1',
  eventId: 'event-1',
  sequence: 7,
  revision: 1,
  body: 'hello',
  mentionedUserIds: [],
  clientRequestId: null,
  occurrenceId: null,
  occurrenceTagged: false,
  occurrenceLabel: null,
  occurrenceStartDate: null,
  createdAt: SENT,
  editedAt: null,
  deletedAt: null,
  author: ANA,
  replyTo: null,
  reactions: [],
  ...overrides,
});

const parent = (overrides: Partial<ParentRow> = {}): ParentRow => ({
  id: 'message-0',
  sequence: 3,
  revision: 1,
  body: 'first',
  deletedAt: null,
  author: BO,
  ...overrides,
});

/** An attendee row as the mention read selects it. */
const attendee = (id: string, username: string, displayName?: string | null) => ({
  user: { id, username, profile: displayName === undefined ? null : { displayName } },
});

describe('CHAT_MESSAGE_SELECT (#1545)', () => {
  // A select, so a column added to the model is served only once it is named
  // here. Naming one is a decision about what every reader of the chat sees.
  it('reads the columns the view serves, and no others', () => {
    expect(Object.keys(CHAT_MESSAGE_SELECT).sort()).toEqual(
      [
        'author',
        'body',
        'clientRequestId',
        'createdAt',
        'deletedAt',
        'editedAt',
        'eventId',
        'id',
        'mentionedUserIds',
        'occurrenceId',
        'occurrenceLabel',
        'occurrenceStartDate',
        'occurrenceTagged',
        'reactions',
        'replyTo',
        'revision',
        'sequence',
      ].sort(),
    );
  });

  it('names no relation of the event or the occurrence', () => {
    expect(CHAT_MESSAGE_SELECT).not.toHaveProperty('event');
    expect(CHAT_MESSAGE_SELECT).not.toHaveProperty('occurrence');
    expect(CHAT_MESSAGE_SELECT).not.toHaveProperty('replies');
    expect(CHAT_MESSAGE_SELECT.replyTo.select).not.toHaveProperty('event');
    expect(CHAT_MESSAGE_SELECT.replyTo.select).not.toHaveProperty('reactions');
  });

  // Only who reacted with what, oldest first, with the id to settle two made in
  // one millisecond, so every read serves one order (#1548).
  it('reads each reaction by its emoji and user, oldest first (#1548)', () => {
    expect(CHAT_MESSAGE_SELECT.reactions).toEqual({
      select: { emoji: true, userId: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  });

  // The names and avatar that show with a user wherever they appear, and
  // nothing else of the account. The fields are written out, so one added to
  // the attendee list's select is not read for every message without a
  // decision made here.
  it("reads an author's public fields only, the replied-to message's author included", () => {
    const user = { id: true, username: true, profile: { select: { avatarUrl: true, displayName: true } } };

    expect(CHAT_MESSAGE_SELECT.author).toEqual({ select: user });
    expect(CHAT_MESSAGE_SELECT.author.select).toBe(ATTENDEE_USER_AND_ROLE_INCLUDE.user.select);
    expect(CHAT_MESSAGE_SELECT.replyTo).toEqual({
      select: { id: true, sequence: true, revision: true, body: true, deletedAt: true, author: { select: user } },
    });
  });
});

describe('toChatMessageDtos (#1545)', () => {
  let db: MockDatabaseService;

  const view = (...rows: ChatMessageRow[]) =>
    toChatMessageDtos(db as unknown as Prisma.TransactionClient, 'event-1', rows);

  const attending = (...rows: object[]) => db.eventAttendee.findMany.mockResolvedValue(rows as never);

  /** The user ids the mention read asked for. */
  const askedFor = (): unknown => db.eventAttendee.findMany.mock.calls[0][0]?.where?.userId;

  beforeEach(() => {
    db = createMockDatabaseService();
    attending();
  });

  it('answers nothing for no rows, and reads nothing', async () => {
    await expect(view()).resolves.toEqual([]);
    expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
  });

  it('serves a message whole', async () => {
    await expect(view(row({ clientRequestId: 'key-1', editedAt: EDITED }))).resolves.toEqual([
      {
        id: 'message-1',
        eventId: 'event-1',
        sequence: 7,
        revision: 1,
        body: 'hello',
        author: {
          id: 'ana',
          username: 'ana',
          displayName: 'Ana B',
          avatarUrl: 'https://media.example/ana.png',
        },
        replyTo: null,
        occurrence: null,
        mentions: [],
        reactions: [],
        clientRequestId: 'key-1',
        createdAt: SENT,
        editedAt: EDITED,
        deletedAt: null,
      },
    ]);
  });

  // The higher revision is the newer copy, whatever order frames and answers
  // arrive in (#1546). The quote carries its own, so a late reply can't show a
  // deleted message's text again.
  it('serves the revision of a message and of the message it replies to (#1546)', async () => {
    const [message] = await view(row({ revision: 3, replyTo: parent({ revision: 2 }) }));

    expect(message.revision).toBe(3);
    expect(message.replyTo?.revision).toBe(2);
  });

  it('keeps the revision of a message replied to that the caller does not read (#1546)', async () => {
    const [message] = await toChatMessageDtos(
      db as unknown as Prisma.TransactionClient,
      'event-1',
      [row({ replyTo: parent({ revision: 4 }) })],
      new Set(['message-0']),
    );

    expect(message.replyTo).toMatchObject({ revision: 4, body: null, author: null });
  });

  it('keeps the order of the rows it is given', async () => {
    const page = await view(row({ id: 'message-9', sequence: 9 }), row({ id: 'message-8', sequence: 8 }));

    expect(page.map(({ id }) => id)).toEqual(['message-9', 'message-8']);
  });

  // A reader is served whom a message names as `mentions`, never the column.
  it('does not serve the column of mentioned ids (#1954)', async () => {
    const [message] = await view(row({ body: 'hi <@ana>', mentionedUserIds: ['ana'] }));

    expect(message).not.toHaveProperty('mentionedUserIds');
  });

  describe('reactions (#1548)', () => {
    const reaction = (emoji: string, userId: string) => ({ emoji, userId });

    it('serves each emoji once, with who reacted with it, both in the order they first reacted', async () => {
      const [message] = await view(
        row({ reactions: [reaction('👍', 'ann'), reaction('❤️', 'bea'), reaction('👍', 'cal')] }),
      );

      expect(message.reactions).toEqual([
        { emoji: '👍', userIds: ['ann', 'cal'] },
        { emoji: '❤️', userIds: ['bea'] },
      ]);
    });

    it('serves none for a message nobody reacted to', async () => {
      const [message] = await view(row());

      expect(message.reactions).toEqual([]);
    });

    // The delete erases them. As with the text, the view doesn't rely on it.
    it('serves none for a deleted message, even from a row that still holds some', async () => {
      const [message] = await view(row({ deletedAt: DELETED, reactions: [reaction('👍', 'ann')] }));

      expect(message.reactions).toEqual([]);
    });

    it('gives each message its own, and the message replied to none', async () => {
      const [first, second] = await view(
        row({ reactions: [reaction('👍', 'ann')], replyTo: parent() }),
        row({ id: 'message-2', reactions: [reaction('🎲', 'bea')] }),
      );

      expect(first.reactions).toEqual([{ emoji: '👍', userIds: ['ann'] }]);
      expect(second.reactions).toEqual([{ emoji: '🎲', userIds: ['bea'] }]);
      expect(first.replyTo).not.toHaveProperty('reactions');
    });
  });

  describe('a deleted message', () => {
    // The delete erases the text. The view doesn't rely on it: a row that
    // still held some would serve none.
    it('has no body, even from a row that still holds text', async () => {
      const [message] = await view(row({ body: ERASED, deletedAt: DELETED }));

      expect(message).toMatchObject({ body: null, deletedAt: DELETED });
      expect(JSON.stringify(message)).not.toContain(ERASED);
    });

    it('has no mentions, and none are looked up for it', async () => {
      attending(attendee('ana', 'ana'));

      const [message] = await view(row({ body: 'hi <@ana>', mentionedUserIds: ['ana'], deletedAt: DELETED }));

      expect(message.mentions).toEqual([]);
      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
    });

    it('keeps its place, its author and its times', async () => {
      await expect(view(row({ body: null, deletedAt: DELETED, editedAt: EDITED }))).resolves.toEqual([
        expect.objectContaining({
          id: 'message-1',
          sequence: 7,
          author: expect.objectContaining({ id: 'ana' }),
          createdAt: SENT,
          editedAt: EDITED,
          deletedAt: DELETED,
        }),
      ]);
    });
  });

  describe('the message replied to', () => {
    it('is served with its place, text, author and deletion', async () => {
      const [message] = await view(row({ replyTo: parent() }));

      expect(message.replyTo).toEqual({
        id: 'message-0',
        sequence: 3,
        revision: 1,
        body: 'first',
        author: { id: 'bo', username: 'bo', displayName: null, avatarUrl: null },
        deletedAt: null,
      });
    });

    // A reply to a message deleted since carries none of its text (#1545).
    it('has no body once it is deleted, even from a row that still holds text', async () => {
      const [message] = await view(row({ replyTo: parent({ body: ERASED, deletedAt: DELETED }) }));

      expect(message.replyTo).toMatchObject({ id: 'message-0', sequence: 3, body: null, deletedAt: DELETED });
      expect(JSON.stringify(message)).not.toContain(ERASED);
    });

    it('has no author once their account is deleted', async () => {
      const [message] = await view(row({ replyTo: parent({ author: null }) }));

      expect(message.replyTo).toMatchObject({ author: null, body: 'first' });
    });

    // The caller found the reader may not read it: the reply still shows what
    // it answers, by its id and place, and none of what it says or who said it.
    it('has no body and no author when the caller names it unreadable, and keeps its place', async () => {
      const rows = [
        row({ replyTo: parent() }),
        row({ id: 'message-2', sequence: 9, replyTo: parent({ id: 'message-1' }) }),
      ];

      const [hidden, shown] = await toChatMessageDtos(
        db as unknown as Prisma.TransactionClient,
        'event-1',
        rows,
        new Set(['message-0']),
      );

      expect(hidden.replyTo).toEqual({
        id: 'message-0',
        sequence: 3,
        revision: 1,
        body: null,
        author: null,
        deletedAt: null,
      });
      expect(shown.replyTo).toMatchObject({ id: 'message-1', body: 'first', author: { id: 'bo' } });
    });
  });

  describe('the author', () => {
    // The account's deletion leaves the message in the conversation with no
    // name on it (#1277).
    it('is null once their account is deleted', async () => {
      const [message] = await view(row({ author: null }));

      expect(message).toMatchObject({ author: null, body: 'hello' });
    });

    it('has no display name or avatar without a profile', async () => {
      const [message] = await view(row({ author: BO }));

      expect(message.author).toEqual({ id: 'bo', username: 'bo', displayName: null, avatarUrl: null });
    });
  });

  describe('the occurrence tag', () => {
    it('is null for a message sent from no occurrence', async () => {
      const [message] = await view(row());

      expect(message.occurrence).toBeNull();
    });

    it('is the occurrence as it read when the message was sent', async () => {
      const [message] = await view(
        row({
          occurrenceId: 'occurrence-1',
          occurrenceTagged: true,
          occurrenceLabel: 'Day 1',
          occurrenceStartDate: STARTS,
        }),
      );

      expect(message.occurrence).toEqual({ id: 'occurrence-1', label: 'Day 1', startDate: STARTS, removed: false });
    });

    // Removing the occurrence nulls the id and keeps the tag (#1543).
    it('is marked removed, with what it read, once its occurrence is gone', async () => {
      const [message] = await view(
        row({ occurrenceId: null, occurrenceTagged: true, occurrenceLabel: 'Day 1', occurrenceStartDate: STARTS }),
      );

      expect(message.occurrence).toEqual({ id: null, label: 'Day 1', startDate: STARTS, removed: true });
    });

    // An occurrence still to be decided has neither, so only the flag tells a
    // removed tag from no tag.
    it('is kept for an occurrence with no label and no start date, removed or not', async () => {
      const [standing, removed] = await view(
        row({ occurrenceId: 'occurrence-1', occurrenceTagged: true }),
        row({ occurrenceId: null, occurrenceTagged: true }),
      );

      expect(standing.occurrence).toEqual({ id: 'occurrence-1', label: null, startDate: null, removed: false });
      expect(removed.occurrence).toEqual({ id: null, label: null, startDate: null, removed: true });
    });
  });

  describe('mentions', () => {
    /** A message naming `mentionedUserIds`, with text that spells each of them as a send stores it. */
    const naming = (mentionedUserIds: string[], overrides: Partial<ChatMessageRow> = {}): ChatMessageRow =>
      row({ body: mentionedUserIds.map((id) => `<@${id}>`).join(' '), mentionedUserIds, ...overrides });

    it('reads nothing when no message names anyone', async () => {
      await view(row(), row({ id: 'message-2', body: 'no one here, not even @ana' }));

      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
    });

    // One read however many messages the page holds. It is scoped to the
    // event, and leaves out no attendee a host removed: a mention of someone
    // removed since still shows their name.
    it("reads the page's names once, from the event's attendees, removed ones included", async () => {
      await view(naming(['ana']), naming(['bo', 'ana'], { id: 'message-2' }));

      expect(db.eventAttendee.findMany).toHaveBeenCalledTimes(1);
      expect(db.eventAttendee.findMany).toHaveBeenCalledWith({
        where: { eventId: 'event-1', userId: { in: ['ana', 'bo'] } },
        select: { user: { select: { id: true, username: true, profile: { select: { displayName: true } } } } },
      });
    });

    it('names each mentioned attendee by username and display name, in the order the column lists them', async () => {
      attending(attendee('ana', 'ana', 'Ana B'), attendee('bo', 'bo'), attendee('cy', 'cy', null));

      const [message] = await view(naming(['cy', 'bo', 'ana']));

      expect(message.mentions).toEqual([
        { userId: 'cy', username: 'cy', displayName: null },
        { userId: 'bo', username: 'bo', displayName: null },
        { userId: 'ana', username: 'ana', displayName: 'Ana B' },
      ]);
    });

    it('gives each message its own mentions', async () => {
      attending(attendee('ana', 'ana', 'Ana B'), attendee('bo', 'bo'));

      const [first, second, third] = await view(
        naming(['ana']),
        naming(['bo'], { id: 'message-2' }),
        row({ id: 'message-3', body: 'hi' }),
      );

      expect(first.mentions.map(({ userId }) => userId)).toEqual(['ana']);
      expect(second.mentions.map(({ userId }) => userId)).toEqual(['bo']);
      expect(third.mentions).toEqual([]);
    });

    // Names come only from this event's attendees: an id that is no
    // attendee's, another event's attendee or a deleted account, names nobody.
    it('leaves out an id that is no attendee of the event', async () => {
      attending(attendee('ana', 'ana', 'Ana B'));

      const [message] = await view(naming(['stranger', 'ana']));

      expect(askedFor()).toEqual({ in: ['stranger', 'ana'] });
      expect(message.mentions).toEqual([{ userId: 'ana', username: 'ana', displayName: 'Ana B' }]);
    });

    it('leaves out an attendee row with no user', async () => {
      attending({ user: null }, attendee('ana', 'ana'));

      const [message] = await view(naming(['ana']));

      expect(message.mentions).toEqual([{ userId: 'ana', username: 'ana', displayName: null }]);
    });

    // A send settles whom a message mentions, and stores their ids beside the
    // text. The view takes its word: an id the text spells in code, or one the
    // column doesn't list, names nobody (#1954).
    it('names who the column lists, not who the text spells', async () => {
      attending(attendee('ana', 'ana', 'Ana B'), attendee('bo', 'bo'));

      const [message] = await view(row({ body: '`<@bo>` <@bo> and <@ana>', mentionedUserIds: ['ana'] }));

      expect(askedFor()).toEqual({ in: ['ana'] });
      expect(message.mentions.map(({ userId }) => userId)).toEqual(['ana']);
    });

    it('names nobody for the text of the message replied to', async () => {
      attending(attendee('ana', 'ana'));

      const [message] = await view(row({ replyTo: parent({ body: 'hi <@ana>' }) }));

      expect(message.mentions).toEqual([]);
      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
    });

    // A code span holding a token, then as many emphasis runs as are parsed:
    // text that once cost a parse for every message of every page (#1954).
    it('parses no Markdown, however the text is written (#1954)', async () => {
      attending(attendee('ana', 'ana'));
      const costly = `\`<@a>\` ${'a~'.repeat(1_990)}`;
      const rows = Array.from({ length: 100 }, (_, n) =>
        row({ id: `message-${n}`, sequence: n, body: costly, mentionedUserIds: n === 0 ? ['ana'] : [] }),
      );

      const page = await view(...rows);

      expect(page).toHaveLength(100);
      expect(page.every(({ body }) => body === costly)).toBe(true);
      expect(page.map(({ mentions }) => mentions.length)).toEqual([1, ...Array<number>(99).fill(0)]);
    });
  });

  // The view is the same for every reader, so it reads nobody's access.
  it('reads nothing but the mentioned attendees', async () => {
    await view(row({ body: 'hi <@ana>', mentionedUserIds: ['ana'], replyTo: parent() }));

    expect(db.eventAttendee.findMany).toHaveBeenCalledTimes(1);
    expect(db.eventAttendee.findFirst).not.toHaveBeenCalled();
    expect(db.user.findMany).not.toHaveBeenCalled();
    expect(db.eventChatMessage.findMany).not.toHaveBeenCalled();
  });
});
