import type { Actor } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import { EventChatAccess, EventParticipationStatus, SystemRole } from '@bge/database';
import type { CodedHttpException, I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { Http } from '@status/codes';
import type { ChatPostRefusal, ChatReadRefusal } from './chat-access';
import type { ChatPolicy } from './chat-facts';
import {
  assertMayPost,
  chatAttendeeNotFound,
  chatAttendeeNotMutable,
  chatCursorConflict,
  chatDeleteNotAllowed,
  chatMessageDeleted,
  chatMessageEmpty,
  chatMessageNotFound,
  chatMuteEndPast,
  chatMuteNotAllowed,
  chatNotAuthor,
  chatOccurrenceNotFound,
  chatPostRefusal,
  chatReactionInvalid,
  chatReadRefusal,
  chatReplyNotFound,
  chatTooManyMentions,
  chatTooManyReactions,
  requireChatReader,
  requireChatUserId,
} from './chat-refusals';

const NOW = new Date('2026-11-26T12:00:00.000Z');
const MUTED_UNTIL = new Date('2026-11-26T13:00:00.000Z');

const ERROR_PHRASE: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
};

/** The whole body a refusal answers with, so a field that shouldn't be there fails too. */
const body = (statusCode: number, code: string, message: unknown, fields: object = {}) => ({
  statusCode,
  error: ERROR_PHRASE[statusCode],
  code,
  message,
  ...fields,
});

/** What `act` threw; fails when it threw nothing. */
const thrownBy = (act: () => void): unknown => {
  try {
    act();
  } catch (error) {
    return error;
  }

  throw new Error('Expected a refusal, and none was thrown');
};

// The codes, statuses and keys below are written out rather than read from the
// maps under test, so a swapped entry fails here (#1545).
const READ_REFUSALS: [ChatReadRefusal, number, I18nPath][] = [
  ['EVENT_CHAT_USER_REQUIRED', 403, 'errors.event_chat.user_required'],
  ['EVENT_CHAT_NOT_FOUND', 404, 'errors.event_chat.not_found'],
  ['EVENT_CHAT_OFF', 403, 'errors.event_chat.off'],
  ['EVENT_CHAT_READ_NOT_ALLOWED', 403, 'errors.event_chat.read_not_allowed'],
];

describe('chatReadRefusal (#1545)', () => {
  it.each(READ_REFUSALS)('answers %s with %i, reading %s', (code, status, key) => {
    const refusal = chatReadRefusal(code);

    expect(refusal.getStatus()).toBe(status);
    expect(refusal.getResponse()).toEqual(body(status, code, t(key)));
  });
});

describe('assertMayPost (#1545)', () => {
  it('throws nothing for a reader who may post', () => {
    expect(() => assertMayPost({ allowed: true })).not.toThrow();
  });

  // Only a host mute has an end to wait for, so only it carries the field.
  it.each<[Exclude<ChatPostRefusal, 'EVENT_CHAT_MUTED'>, I18nPath]>([
    ['EVENT_CHAT_READ_ONLY', 'errors.event_chat.read_only'],
    ['EVENT_CHAT_POST_NOT_ALLOWED', 'errors.event_chat.post_not_allowed'],
    ['EVENT_CHAT_EDIT_NOT_ALLOWED', 'errors.event_chat.edit_not_allowed'],
  ])('refuses %s with 403, reading %s', (refusal, key) => {
    const thrown = thrownBy(() => assertMayPost({ allowed: false, refusal, mutedUntil: null }));

    expect(thrown).toMatchObject({ status: Http.Forbidden, response: body(403, refusal, t(key)) });
    expect(thrown).not.toHaveProperty('response.mutedUntil');
  });

  it.each<[string, Date | null, string | null]>([
    ['its end as an ISO string', MUTED_UNTIL, '2026-11-26T13:00:00.000Z'],
    ['a null end while it holds until lifted', null, null],
  ])('refuses EVENT_CHAT_MUTED with 403 and %s', (_name, mutedUntil, sent) => {
    const thrown = thrownBy(() => assertMayPost({ allowed: false, refusal: 'EVENT_CHAT_MUTED', mutedUntil }));

    expect(thrown).toMatchObject({
      status: Http.Forbidden,
      response: body(403, 'EVENT_CHAT_MUTED', t('errors.event_chat.muted'), { mutedUntil: sent }),
    });
  });
});

// The chat's live topic refuses a typing signal with what a send is refused with, without throwing it (#1549).
describe('chatPostRefusal (#1549)', () => {
  it('builds the refusal assertMayPost throws, a host mute’s end included (#1549)', () => {
    const post = { allowed: false, refusal: 'EVENT_CHAT_MUTED', mutedUntil: MUTED_UNTIL } as const;

    expect(chatPostRefusal(post)).toMatchObject({
      status: Http.Forbidden,
      response: body(403, 'EVENT_CHAT_MUTED', t('errors.event_chat.muted'), {
        mutedUntil: '2026-11-26T13:00:00.000Z',
      }),
    });
    expect(thrownBy(() => assertMayPost(post))).toEqual(chatPostRefusal(post));
  });

  it('carries no mutedUntil for any other refusal (#1549)', () => {
    const refusal = chatPostRefusal({ allowed: false, refusal: 'EVENT_CHAT_READ_ONLY', mutedUntil: null });

    expect(refusal).toMatchObject({
      status: Http.Forbidden,
      response: body(403, 'EVENT_CHAT_READ_ONLY', t('errors.event_chat.read_only')),
    });
    expect(refusal).not.toHaveProperty('response.mutedUntil');
  });
});

describe('the refusals of a message request (#1545)', () => {
  it.each<[string, number, () => CodedHttpException, I18nPath]>([
    ['EVENT_CHAT_DELETE_NOT_ALLOWED', 403, chatDeleteNotAllowed, 'errors.event_chat.delete_not_allowed'],
    ['EVENT_CHAT_NOT_AUTHOR', 403, chatNotAuthor, 'errors.event_chat.not_author'],
    ['EVENT_CHAT_MESSAGE_NOT_FOUND', 404, chatMessageNotFound, 'errors.event_chat.message_not_found'],
    ['EVENT_CHAT_MESSAGE_DELETED', 409, chatMessageDeleted, 'errors.event_chat.message_deleted'],
    ['EVENT_CHAT_MESSAGE_EMPTY', 400, chatMessageEmpty, 'errors.event_chat.message_empty'],
    ['EVENT_CHAT_REPLY_NOT_FOUND', 400, chatReplyNotFound, 'errors.event_chat.reply_not_found'],
    ['EVENT_CHAT_OCCURRENCE_NOT_FOUND', 400, chatOccurrenceNotFound, 'errors.event_chat.occurrence_not_found'],
    ['EVENT_CHAT_CURSOR_CONFLICT', 400, chatCursorConflict, 'errors.event_chat.cursor_conflict'],
  ])('answers %s with %i and no fields', (code, status, refuse, key) => {
    const refusal = refuse();

    expect(refusal.getStatus()).toBe(status);
    expect(refusal.getResponse()).toEqual(body(status, code, t(key)));
  });

  it('answers EVENT_CHAT_TOO_MANY_MENTIONS with 400, naming the most a message may mention', () => {
    const refusal = chatTooManyMentions(20);

    expect(refusal.getStatus()).toBe(400);
    expect(refusal.getResponse()).toEqual(
      body(400, 'EVENT_CHAT_TOO_MANY_MENTIONS', t('errors.event_chat.too_many_mentions', { max: 20 }), { max: 20 }),
    );
  });
});

describe('the refusals of a reaction request (#1548)', () => {
  it('answers EVENT_CHAT_REACTION_INVALID with 400 and no fields', () => {
    const refusal = chatReactionInvalid();

    expect(refusal.getStatus()).toBe(400);
    expect(refusal.getResponse()).toEqual(
      body(400, 'EVENT_CHAT_REACTION_INVALID', t('errors.event_chat.reaction_invalid')),
    );
  });

  it('answers EVENT_CHAT_TOO_MANY_REACTIONS with 409, naming the most different emoji a message holds', () => {
    const refusal = chatTooManyReactions(20);

    expect(refusal.getStatus()).toBe(409);
    expect(refusal.getResponse()).toEqual(
      body(409, 'EVENT_CHAT_TOO_MANY_REACTIONS', t('errors.event_chat.too_many_reactions', { max: 20 }), { max: 20 }),
    );
  });
});

describe('the refusals of a host mute request (#1552)', () => {
  it.each<[string, number, () => CodedHttpException, I18nPath]>([
    ['EVENT_CHAT_MUTE_NOT_ALLOWED', 403, chatMuteNotAllowed, 'errors.event_chat.mute_not_allowed'],
    ['EVENT_CHAT_ATTENDEE_NOT_FOUND', 404, chatAttendeeNotFound, 'errors.event_chat.attendee_not_found'],
    ['EVENT_CHAT_ATTENDEE_NOT_MUTABLE', 409, chatAttendeeNotMutable, 'errors.event_chat.attendee_not_mutable'],
    ['EVENT_CHAT_MUTE_END_PAST', 400, chatMuteEndPast, 'errors.event_chat.mute_end_past'],
  ])('answers %s with %i and no fields', (code, status, refuse, key) => {
    const refusal = refuse();

    expect(refusal.getStatus()).toBe(status);
    expect(refusal.getResponse()).toEqual(body(status, code, t(key)));
  });
});

describe('requireChatUserId (#1545)', () => {
  const USER: Actor = { kind: 'user', userId: 'user-1' };

  it('answers the id of a user signed in as themself', () => {
    expect(requireChatUserId(USER)).toBe('user-1');
  });

  // An API key, a plugin acting for a user and an anonymous user each carry a
  // user id. None of them is that user signed in, so none is answered it.
  it.each<[string, Actor | null]>([
    ['a missing actor', null],
    ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-1' }],
    ['a plugin acting for a user', { kind: 'plugin', pluginId: 'plugin-1', unit: SERVER_PLUGIN_UNIT, trigger: USER }],
    ['the system', { kind: 'system', reason: 'test' }],
    ['a foreign system', { kind: 'external', system: 'gateway', identifier: 'gw-1' }],
    ['an anonymous user', { kind: 'anonymous', userId: 'user-1' }],
  ])('refuses %s with 403 EVENT_CHAT_USER_REQUIRED', (_name, actor) => {
    expect(thrownBy(() => requireChatUserId(actor))).toMatchObject({
      status: Http.Forbidden,
      response: body(403, 'EVENT_CHAT_USER_REQUIRED', t('errors.event_chat.user_required')),
    });
  });
});

describe('requireChatReader (#1545)', () => {
  let db: MockDatabaseService;

  const USER: Actor = { kind: 'user', userId: 'user-1' };

  const POLICY: ChatPolicy = {
    chatEnabled: true,
    chatReadAccess: EventChatAccess.AllAttendees,
    chatPostAccess: EventChatAccess.AllAttendees,
    chatSpectatorsMayPost: false,
  };

  /** An attending participant's row, as the facts read selects it. */
  const row = (overrides: object = {}) => ({
    id: 'attendee-1',
    status: EventParticipationStatus.Attending,
    role: {
      role: {
        name: SystemRole.EventParticipant,
        permissions: [
          { permission: { slug: 'read:event_chat_message' } },
          { permission: { slug: 'create:event_chat_message' } },
        ],
      },
    },
    event: { cancelledAt: null, archivedAt: null, policy: POLICY },
    chatState: null,
    ...overrides,
  });

  const requireReader = (actor: Actor | null) =>
    requireChatReader(db as unknown as Prisma.TransactionClient, actor, 'event-1', NOW);

  beforeEach(() => {
    db = createMockDatabaseService();
    db.eventAttendee.findFirst.mockResolvedValue(row() as never);
  });

  it('answers the access of a reader', async () => {
    await expect(requireReader(USER)).resolves.toEqual({
      canRead: true,
      attendeeId: 'attendee-1',
      moderates: false,
      mayDeleteOwn: false,
      post: { allowed: true },
      edit: { allowed: false, refusal: 'EVENT_CHAT_EDIT_NOT_ALLOWED', mutedUntil: null },
    });
  });

  it('judges a host mute at the moment it is given', async () => {
    db.eventAttendee.findFirst.mockResolvedValue(
      row({ chatState: { hostMutedAt: new Date('2026-11-26T10:00:00.000Z'), hostMutedUntil: MUTED_UNTIL } }) as never,
    );

    await expect(requireReader(USER)).resolves.toMatchObject({ post: { refusal: 'EVENT_CHAT_MUTED' } });
    await expect(
      requireChatReader(db as unknown as Prisma.TransactionClient, USER, 'event-1', MUTED_UNTIL),
    ).resolves.toMatchObject({ post: { allowed: true } });
  });

  // Signed in as themself or not at all: a missing actor answers as a plugin
  // or an API key does, and nothing is read, so it learns nothing of the event.
  it.each<[string, Actor | null]>([
    ['a missing actor', null],
    ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-1' }],
    ['a plugin acting for a user', { kind: 'plugin', pluginId: 'plugin-1', unit: SERVER_PLUGIN_UNIT, trigger: USER }],
    ['an anonymous user', { kind: 'anonymous', userId: 'user-1' }],
  ])('refuses %s with 403 EVENT_CHAT_USER_REQUIRED, reading nothing', async (_name, actor) => {
    await expect(requireReader(actor)).rejects.toMatchObject({
      status: Http.Forbidden,
      response: { code: 'EVENT_CHAT_USER_REQUIRED' },
    });
    expect(db.eventAttendee.findFirst).not.toHaveBeenCalled();
  });

  it.each<[string, number, object | null]>([
    ['EVENT_CHAT_NOT_FOUND', Http.NotFound, null],
    ['EVENT_CHAT_NOT_FOUND', Http.NotFound, row({ role: null })],
    [
      'EVENT_CHAT_OFF',
      Http.Forbidden,
      row({ event: { cancelledAt: null, archivedAt: null, policy: { ...POLICY, chatEnabled: false } } }),
    ],
    [
      'EVENT_CHAT_READ_NOT_ALLOWED',
      Http.Forbidden,
      row({
        status: EventParticipationStatus.Invited,
        event: {
          cancelledAt: null,
          archivedAt: null,
          policy: { ...POLICY, chatReadAccess: EventChatAccess.Attending },
        },
      }),
    ],
  ])('refuses what the access decision refuses: %s with %i', async (code, status, found) => {
    db.eventAttendee.findFirst.mockResolvedValue(found as never);

    await expect(requireReader(USER)).rejects.toMatchObject({ status, response: { code } });
  });
});
