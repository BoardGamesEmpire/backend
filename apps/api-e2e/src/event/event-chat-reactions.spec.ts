import { ResourceType, SystemRole } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { auditRowsDuring } from './event-audit';
import { queued } from './event-chat-queue';
import { createEventChatClient } from './event-chat-request';
import { chatMessageEnvelope } from './event-chat-wire';
import { hoursFromNow } from './event-fixtures';
import { inviteAndAccept } from './event-join';
import { createEventClient, EVENTS_PATH } from './event-request';

const THUMBS = '👍';

/** A heart with no selector, and as the server stores it. */
const HEART_TEXT_STYLE = '\u2764';
const HEART = '\u2764\uFE0F';

/** The most different emoji one message holds (#1548). */
const MAX_DISTINCT = 20;

/**
 * Reactions to an event chat's messages, over the real routes and a real
 * database (#1548). What is stored is read from the rows, through the suite's
 * own database client. Where two requests meet, a barrier holds the message's
 * row, and the test goes on once the database says both are waiting.
 */
describe('event chat reactions (#1548)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const chat = createEventChatClient(baseUrl);
  const { createdEventId } = createEventClient(baseUrl);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const storedMessage = (id: string) => db.client.eventChatMessage.findUniqueOrThrow({ where: { id } });

  const storedReactions = (messageId: string) =>
    db.client.eventChatReaction.findMany({ where: { messageId }, orderBy: { createdAt: 'asc' } });

  /** A host and a participant on one event, and a message of the host's. */
  const arrange = async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const eventId = await createdEventId(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);
    const { id: messageId } = await chat.sent(host, eventId, 'Which game?');

    return { attendeeId, host, participant, eventId, messageId };
  };

  const react = async (actor: AuthenticatedActor, eventId: string, messageId: string, emoji: string) =>
    chatMessageEnvelope(
      await chat.react(actor, eventId, messageId, emoji).expect(200),
      'PUT /api/events/:eventId/chat/messages/:messageId/reactions/:emoji',
    );

  const unreact = async (actor: AuthenticatedActor, eventId: string, messageId: string, emoji: string) =>
    chatMessageEnvelope(
      await chat.unreact(actor, eventId, messageId, emoji).expect(200),
      'DELETE /api/events/:eventId/chat/messages/:messageId/reactions/:emoji',
    );

  it('raises the revision for each change and not for a repeat, and the history serves the same message', async () => {
    const { participant, eventId, messageId } = await arrange();
    const held = [{ emoji: THUMBS, userIds: [participant.user.id] }];

    const added = await react(participant, eventId, messageId, THUMBS);
    const repeated = await react(participant, eventId, messageId, THUMBS);
    const removed = await unreact(participant, eventId, messageId, THUMBS);
    const removedAgain = await unreact(participant, eventId, messageId, THUMBS);

    expect([added, repeated, removed, removedAgain].map(({ revision }) => revision)).toEqual([2, 2, 3, 3]);
    expect([added, repeated, removed, removedAgain].map(({ reactions }) => reactions)).toEqual([held, held, [], []]);
    expect((await chat.page(participant, eventId)).messages).toEqual([removedAgain]);
    expect(await storedReactions(messageId)).toEqual([]);
  });

  it('serves each emoji once, in the order it was first reacted with, and its users in theirs', async () => {
    const { host, participant, eventId, messageId } = await arrange();

    await react(host, eventId, messageId, THUMBS);
    await react(participant, eventId, messageId, HEART);
    const answer = await react(participant, eventId, messageId, THUMBS);

    expect(answer.reactions).toEqual([
      { emoji: THUMBS, userIds: [host.user.id, participant.user.id] },
      { emoji: HEART, userIds: [participant.user.id] },
    ]);
    expect((await chat.page(host, eventId)).messages).toEqual([answer]);
  });

  it('takes a heart with no selector as the same reaction, added and removed', async () => {
    const { participant, eventId, messageId } = await arrange();

    const added = await react(participant, eventId, messageId, HEART_TEXT_STYLE);
    expect(added.reactions).toEqual([{ emoji: HEART, userIds: [participant.user.id] }]);

    const removed = await unreact(participant, eventId, messageId, HEART_TEXT_STYLE);
    expect(removed.reactions).toEqual([]);
    expect(await storedReactions(messageId)).toEqual([]);
  });

  // A client that lost the answer to a reaction sends it again, whatever has
  // happened to the caller's right to post since (ADR 0002).
  describe('once the caller may no longer post', () => {
    it('under a host mute, takes no new reaction, answers one already held, and lets it be removed', async () => {
      const { attendeeId, host, participant, eventId, messageId } = await arrange();
      const added = await react(participant, eventId, messageId, HEART);
      const until = hoursFromNow(24);
      await chat.muted(host, eventId, attendeeId, { until });

      const refused = await chat.react(participant, eventId, messageId, THUMBS);
      expectErrorEnvelope(refused, { status: 403, code: 'EVENT_CHAT_MUTED' });
      expect(refused.body.mutedUntil).toBe(until);

      expect(await react(participant, eventId, messageId, HEART_TEXT_STYLE)).toEqual(added);

      const removed = await unreact(participant, eventId, messageId, HEART);
      expect(removed).toMatchObject({ reactions: [], revision: added.revision + 1 });
      // Taken back, it is a new reaction again.
      expectErrorEnvelope(await chat.react(participant, eventId, messageId, HEART), {
        status: 403,
        code: 'EVENT_CHAT_MUTED',
      });
      expect(await storedReactions(messageId)).toEqual([]);
    });

    it('in a cancelled event, takes no new reaction, answers one already held, and lets it be removed', async () => {
      const { host, participant, eventId, messageId } = await arrange();
      const added = await react(participant, eventId, messageId, HEART);
      await chat.transition(host, eventId, 'cancel').expect(200);

      expectErrorEnvelope(await chat.react(participant, eventId, messageId, THUMBS), {
        status: 403,
        code: 'EVENT_CHAT_READ_ONLY',
      });
      expect(await react(participant, eventId, messageId, HEART)).toEqual(added);
      expect((await unreact(participant, eventId, messageId, HEART)).reactions).toEqual([]);
    });

    it('answers someone removed from the event 404, though they hold the reaction', async () => {
      const { attendeeId, host, participant, eventId, messageId } = await arrange();
      await react(participant, eventId, messageId, HEART);
      await chat.removeAttendee(host, eventId, attendeeId).expect(200);

      expectErrorEnvelope(await chat.react(participant, eventId, messageId, HEART), {
        status: 404,
        code: 'EVENT_CHAT_NOT_FOUND',
      });
    });
  });

  describe('refusals', () => {
    it('refuses a spectator who may not post, a non-attendee and an API key, and stores nothing', async () => {
      const { host, participant, eventId, messageId } = await arrange();
      const spectator = await actors.user();
      await inviteAndAccept(baseUrl, host, spectator, eventId, SystemRole.EventSpectator);
      const stranger = await actors.user();
      const key = await mintApiKey(baseUrl, db.client, participant);

      expectErrorEnvelope(await chat.react(spectator, eventId, messageId, THUMBS), {
        status: 403,
        code: 'EVENT_CHAT_POST_NOT_ALLOWED',
      });
      for (const response of [
        await chat.react(stranger, eventId, messageId, THUMBS),
        await chat.unreact(stranger, eventId, messageId, THUMBS),
      ]) {
        expectErrorEnvelope(response, { status: 404, code: 'EVENT_CHAT_NOT_FOUND' });
      }

      for (const response of [
        await chat.react(key, eventId, messageId, THUMBS),
        await chat.unreact(key, eventId, messageId, THUMBS),
      ]) {
        expectErrorEnvelope(response, { status: 403, code: 'EVENT_CHAT_USER_REQUIRED' });
      }

      expect(await storedReactions(messageId)).toEqual([]);
      // Control: the same request from someone who may.
      await react(participant, eventId, messageId, THUMBS);
    });

    it("finds no message of another event's chat, for a host of both", async () => {
      const { host, eventId } = await arrange();
      const otherEventId = await createdEventId(host);
      const elsewhere = await chat.sent(host, otherEventId, 'In the other event');

      for (const response of [
        await chat.react(host, eventId, elsewhere.id, THUMBS),
        await chat.unreact(host, eventId, elsewhere.id, THUMBS),
      ]) {
        expectErrorEnvelope(response, { status: 404, code: 'EVENT_CHAT_MESSAGE_NOT_FOUND' });
      }

      expect(await storedReactions(elsewhere.id)).toEqual([]);
      // Control: in its own event it takes one.
      await react(host, otherEventId, elsewhere.id, THUMBS);
    });

    it('finds no message a direct denial hides from the caller', async () => {
      const host = await actors.user();
      const admin = await actors.admin();
      const denied = await actors.user();
      const eventId = await createdEventId(host);
      const hidden = await chat.sent(host, eventId, 'Not for them');
      const shown = await chat.sent(host, eventId, 'For everyone');
      // A read with no condition of its own, pinned to the one message, before
      // the user's first request, so no ability of theirs is kept from before it.
      const { id: permissionId } = await db.client.permission.findUniqueOrThrow({
        where: { slug: 'read:event' },
        select: { id: true },
      });
      await db.client.userPermission.create({
        data: {
          userId: denied.user.id,
          permissionId,
          resourceType: ResourceType.EventChatMessage,
          resourceId: hidden.id,
          inverted: true,
          grantedById: admin.user.id,
        },
      });
      await inviteAndAccept(baseUrl, host, denied, eventId);

      expectErrorEnvelope(await chat.react(denied, eventId, hidden.id, THUMBS), {
        status: 404,
        code: 'EVENT_CHAT_MESSAGE_NOT_FOUND',
      });
      expect(await storedReactions(hidden.id)).toEqual([]);
      // Control: the message beside it takes theirs.
      await react(denied, eventId, shown.id, THUMBS);
    });

    it('answers 400 for text that is not one emoji, and for a path that is not valid percent-encoding', async () => {
      const { participant, eventId, messageId } = await arrange();

      expectErrorEnvelope(await chat.react(participant, eventId, messageId, 'ok'), {
        status: 400,
        code: 'EVENT_CHAT_REACTION_INVALID',
      });

      const path = `${EVENTS_PATH}/${eventId}/chat/messages/${messageId}/reactions/%E0%A4%A`;
      for (const response of [
        await request(baseUrl).put(path).set(participant.headers),
        await request(baseUrl).delete(path).set(participant.headers),
      ]) {
        expectErrorEnvelope(response, { status: 400, code: 'REQUEST_PATH_UNREADABLE' });
      }

      expect(await storedReactions(messageId)).toEqual([]);
    });
  });

  it("erases a deleted message's reactions, and takes no more", async () => {
    const { host, participant, eventId, messageId } = await arrange();
    await react(host, eventId, messageId, THUMBS);
    await react(participant, eventId, messageId, HEART);

    const response = await chat.delete(host, eventId, messageId).expect(200);
    const placeholder = chatMessageEnvelope(response, 'DELETE /api/events/:eventId/chat/messages/:messageId');

    expect(placeholder.reactions).toEqual([]);
    expect(await storedReactions(messageId)).toEqual([]);
    expectErrorEnvelope(await chat.react(participant, eventId, messageId, THUMBS), {
      status: 409,
      code: 'EVENT_CHAT_MESSAGE_DELETED',
    });
    // Removing one is no change, and answers the placeholder.
    await expect(unreact(participant, eventId, messageId, THUMBS)).resolves.toEqual(placeholder);
  });

  describe('two requests at one message', () => {
    const messageRow = (messageId: string) => ({
      sql: 'SELECT id FROM event_chat_messages WHERE id = $1 FOR UPDATE',
      params: [messageId],
    });

    const LOCKS_THE_MESSAGE = /event_chat_messages.*FOR NO KEY UPDATE/s;

    it('lets only one of two new emoji past the cap', async () => {
      const { host, participant, eventId, messageId } = await arrange();
      // Nineteen different emoji already.
      await db.client.eventChatReaction.createMany({
        data: Array.from({ length: MAX_DISTINCT - 1 }, (_, n) => ({
          messageId,
          userId: host.user.id,
          emoji: String.fromCodePoint(0x1f600 + n),
        })),
      });

      const { answers, waitedOn } = await queued({
        lock: messageRow(messageId),
        first: () => chat.react(participant, eventId, messageId, '🎲'),
        second: () => chat.react(host, eventId, messageId, '🎯'),
      });

      const [first, second] = answers;
      expect(first.status).toBe(200);
      expectErrorEnvelope(second, { status: 409, code: 'EVENT_CHAT_TOO_MANY_REACTIONS' });
      expect(second.body.max).toBe(MAX_DISTINCT);
      expect(new Set((await storedReactions(messageId)).map(({ emoji }) => emoji)).size).toBe(MAX_DISTINCT);
      // Both were past every check but the one under the message's lock.
      expect(waitedOn).toEqual([expect.stringMatching(LOCKS_THE_MESSAGE), expect.stringMatching(LOCKS_THE_MESSAGE)]);
    });

    it('refuses a reaction queued behind the delete, and leaves no row', async () => {
      const { host, participant, eventId, messageId } = await arrange();

      const { answers, waitedOn } = await queued({
        lock: messageRow(messageId),
        first: () => chat.delete(host, eventId, messageId),
        second: () => chat.react(participant, eventId, messageId, THUMBS),
      });

      const [removal, reaction] = answers;
      expect(removal.status).toBe(200);
      expectErrorEnvelope(reaction, { status: 409, code: 'EVENT_CHAT_MESSAGE_DELETED' });
      expect(await storedReactions(messageId)).toEqual([]);
      expect(await storedMessage(messageId)).toMatchObject({ body: null, revision: 2 });
      expect(waitedOn).toEqual([
        expect.stringMatching(/UPDATE.*event_chat_messages/s),
        expect.stringMatching(LOCKS_THE_MESSAGE),
      ]);
    });
  });

  it('writes no audit row for a reaction added or removed', async () => {
    const { participant, eventId, messageId } = await arrange();

    const { auditRows } = await auditRowsDuring(baseUrl, db.client, participant, async () => {
      await react(participant, eventId, messageId, THUMBS);
      await unreact(participant, eventId, messageId, THUMBS);
    });

    expect(auditRows).toBe(0);
    expect(await db.client.auditLog.count({ where: { subjectId: messageId } })).toBe(0);
  });
});
