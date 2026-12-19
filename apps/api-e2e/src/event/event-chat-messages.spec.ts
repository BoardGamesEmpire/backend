import { EventChatAccess, EventParticipationStatus, ResourceType } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import type { Response, Test } from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { Barrier } from '../support/lock-barrier';
import {
  backendsQueuedBehind,
  expectBackendsQueuedBehind,
  expectLockWaiter,
  withBarrier,
} from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { auditRowsDuring } from './event-audit';
import { createEventChatClient, freshMarker } from './event-chat-request';
import type { ChatMessageWire } from './event-chat-wire';
import { chatMessageEnvelope } from './event-chat-wire';
import { arrangeAttendee, hoursFromNow } from './event-fixtures';
import { inviteAndAccept } from './event-join';
import { createEventClient } from './event-request';
import { eventReplayEnvelope } from './event-wire';

/** The most characters a message may be sent with, and the most users it may mention (#1545). */
const MAX_CHARACTERS = 4_000;
const MAX_MENTIONS = 20;

/**
 * An event chat's messages, over the real routes and a real database (#1545).
 *
 * What is stored is read from the row itself, through the suite's own database
 * client: an answer could leave out what the row still holds. A message's text
 * is a word made for the test where it must be gone afterwards, and each such
 * test first reads it where it is, so finding none later means something.
 *
 * Where two requests meet, a barrier holds a row one of them needs, and the
 * test goes on once the database says both are waiting. A pair of requests
 * merely sent together would pass whichever order they ran in.
 */
describe('event chat messages (#1545)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const chat = createEventChatClient(baseUrl);
  const { createEvent, createdEventId } = createEventClient(baseUrl);

  /** Generous for the reason `event-delete-race.spec.ts` gives: a cold request clears several guards first. */
  const REQUEST_REACHES_LOCK_MS = 20_000;

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const freshKey = (): string => `e2e-key-${randomUUID()}`;

  const storedMessage = (id: string) => db.client.eventChatMessage.findUniqueOrThrow({ where: { id } });

  const storedMessages = (eventId: string) =>
    db.client.eventChatMessage.findMany({ where: { eventId }, orderBy: { sequence: 'asc' } });

  const sequencesOf = (messages: readonly { readonly sequence: number }[]): number[] =>
    messages.map(({ sequence }) => sequence);

  /** How far the attendee has read, or `undefined` while they have no chat state. */
  const lastReadOf = async (eventId: string, actor: AuthenticatedActor): Promise<number | undefined> =>
    (
      await db.client.eventChatState.findFirst({
        where: { attendee: { eventId, userId: actor.user.id } },
        select: { lastReadSequence: true },
      })
    )?.lastReadSequence;

  /** An event of `host`'s with one date, and that date's id. */
  const eventWithOccurrence = async (host: AuthenticatedActor, label: string, startDate = hoursFromNow(24)) => {
    const event = eventReplayEnvelope(
      await createEvent(host, { occurrences: [{ label, startDate }] }).expect(201),
      'POST /api/events with one date',
    );

    return { eventId: event.id, occurrenceId: event.occurrences[0].id };
  };

  /** A host and a participant on one event. */
  const hostAndParticipant = async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const eventId = await createdEventId(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);

    return { host, participant, eventId, attendeeId };
  };

  /** A request that is expected to wait, sent now and kept hold of safely, as `event-delete-race.spec.ts` sends one. */
  const fire = (send: () => Test) => {
    let outcome: string | undefined;
    const settled = send().then(
      (response) => {
        outcome = `HTTP ${response.status}`;

        return response;
      },
      (error: unknown) => {
        outcome = `it failed: ${error instanceof Error ? error.message : String(error)}`;
        throw error;
      },
    );

    settled.catch(() => undefined);

    return { settled, settledEarly: () => outcome };
  };

  /** The barrier's own backends, which are never a request under test. */
  const barrierPids = (barrier: Barrier): number[] => [barrier.waiter.pid, barrier.observer.pid];

  /**
   * Holds the row `lock` names, sends `first` and waits until it is queued on
   * it, then sends `second` and waits until both are queued: the second behind
   * the holder, or behind the first. The holder lets go once `meanwhile` is
   * done, if given. Answers both, in the order sent, and the statements they
   * waited on, the first's first.
   */
  const queued = async (options: {
    readonly first: () => Test;
    readonly lock: { readonly params: readonly unknown[]; readonly sql: string };
    readonly meanwhile?: () => Promise<void>;
    readonly second: () => Test;
  }): Promise<{ answers: readonly [Response, Response]; waitedOn: readonly [string, string] }> =>
    withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await expect(holder.query(options.lock.sql, options.lock.params)).resolves.toHaveLength(1);

      const first = fire(options.first);
      const firstWaiter = await expectLockWaiter(barrier, {
        heldBy: holder.pid,
        description: 'the first request',
        timeoutMs: REQUEST_REACHES_LOCK_MS,
        exclude: barrierPids(barrier),
        settledEarly: first.settledEarly,
      });

      const second = fire(options.second);
      await Promise.race([
        expectBackendsQueuedBehind(barrier, {
          heldBy: holder.pid,
          count: 2,
          description: 'the first request, and the second behind it',
          timeoutMs: REQUEST_REACHES_LOCK_MS,
        }),
        // One that takes no lock answers at once, and is told apart from one that is slow.
        second.settled.then(({ status }): never => {
          throw new Error(`The second request answered HTTP ${status} without waiting for the first`);
        }),
      ]);

      // A waiter's statement, as first seen, can be older than its wait
      // (#1594). Both are waiting by now, so one more look names what each
      // waits on, the two together.
      const waiters = await backendsQueuedBehind(barrier.observer, holder.pid, barrierPids(barrier));
      const statementOf = (isFirst: boolean) =>
        waiters.find(({ pid }) => (pid === firstWaiter.pid) === isFirst)?.query ?? 'no statement: it no longer waits';

      await options.meanwhile?.();

      // Let go before anything else is asked: both requests are inside
      // interactive transactions, and one that outlives its budget answers 500.
      await holder.rollback();

      return {
        answers: [await first.settled, await second.settled],
        waitedOn: [statementOf(true), statementOf(false)],
      };
    });

  describe('sending', () => {
    it('answers the message as the history serves it: numbered from 1, with its author, reply, occurrence tag and key', async () => {
      const host = await actors.user();
      const startDate = hoursFromNow(24);
      const { eventId, occurrenceId } = await eventWithOccurrence(host, 'Saturday', startDate);
      const participant = await actors.user();
      await inviteAndAccept(baseUrl, host, participant, eventId);
      const clientRequestId = freshKey();

      const first = await chat.sent(host, eventId, 'Bring **snacks**');
      const reply = await chat.sent(participant, eventId, {
        body: 'Will do',
        clientRequestId,
        occurrenceId,
        replyToId: first.id,
      });

      const author = (actor: AuthenticatedActor) =>
        expect.objectContaining({ id: actor.user.id, username: actor.user.username });
      expect(first).toEqual<ChatMessageWire>({
        id: expect.any(String),
        eventId,
        sequence: 1,
        revision: 1,
        body: 'Bring **snacks**',
        author: author(host),
        replyTo: null,
        occurrence: null,
        mentions: [],
        clientRequestId: null,
        createdAt: expect.any(String),
        editedAt: null,
        deletedAt: null,
      });
      expect(reply).toEqual<ChatMessageWire>({
        id: expect.any(String),
        eventId,
        sequence: 2,
        revision: 1,
        body: 'Will do',
        author: author(participant),
        replyTo: {
          id: first.id,
          sequence: 1,
          revision: 1,
          body: 'Bring **snacks**',
          author: author(host),
          deletedAt: null,
        },
        occurrence: { id: occurrenceId, label: 'Saturday', startDate, removed: false },
        mentions: [],
        clientRequestId,
        createdAt: expect.any(String),
        editedAt: null,
        deletedAt: null,
      });

      const { messages } = await chat.page(host, eventId);
      expect(messages).toEqual([reply, first]);

      // The occurrence tag is what a client lists an occurrence's messages by.
      const tagged = await chat.page(host, eventId, { occurrenceId });
      expect(tagged.messages).toEqual([reply]);
    });

    it("refuses a reply to another event's message, and a tag of another event's occurrence, and takes no number for either", async () => {
      const host = await actors.user();
      const other = await eventWithOccurrence(host, 'Elsewhere');
      const { eventId, occurrenceId } = await eventWithOccurrence(host, 'Here');
      // The host hosts both, so nothing but the event tells the two apart.
      const elsewhere = await chat.sent(host, other.eventId, 'In the other event');
      const here = await chat.sent(host, eventId, 'In this event');
      const before = await storedMessages(eventId);

      for (const replyToId of [elsewhere.id, randomUUID()]) {
        expectErrorEnvelope(await chat.send(host, eventId, { body: 'A reply', replyToId }), {
          status: 400,
          code: 'EVENT_CHAT_REPLY_NOT_FOUND',
        });
      }

      for (const taggedId of [other.occurrenceId, randomUUID()]) {
        expectErrorEnvelope(await chat.send(host, eventId, { body: 'Tagged', occurrenceId: taggedId }), {
          status: 400,
          code: 'EVENT_CHAT_OCCURRENCE_NOT_FOUND',
        });
      }

      expect(await storedMessages(eventId)).toEqual(before);

      // Control: the same two, of this event.
      const accepted = await chat.sent(host, eventId, { body: 'A reply', occurrenceId, replyToId: here.id });
      expect(accepted.replyTo?.id).toBe(here.id);
      expect(accepted.occurrence?.id).toBe(occurrenceId);
      expect(accepted.sequence).toBe(here.sequence + 1);
    });

    it("finds no message of another event's chat to edit or delete, for a host of both", async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host);
      const otherEventId = await createdEventId(host);
      const elsewhere = await chat.sent(host, otherEventId, 'In the other event');
      const before = await storedMessage(elsewhere.id);

      for (const response of [
        await chat.edit(host, eventId, elsewhere.id, 'Edited from here'),
        await chat.delete(host, eventId, elsewhere.id),
      ]) {
        expectErrorEnvelope(response, { status: 404, code: 'EVENT_CHAT_MESSAGE_NOT_FOUND' });
      }

      expect(await storedMessage(elsewhere.id)).toEqual(before);

      // Control: both work under the message's own event.
      await chat.edit(host, otherEventId, elsewhere.id, 'Edited').expect(200);
      await chat.delete(host, otherEventId, elsewhere.id).expect(200);
    });

    it("moves the author's last read sequence to their message's number, and no one else's", async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      expect(await lastReadOf(eventId, host)).toBeUndefined();

      const first = await chat.sent(host, eventId, 'One');
      expect(await lastReadOf(eventId, host)).toBe(first.sequence);
      expect(await lastReadOf(eventId, participant)).toBeUndefined();

      const second = await chat.sent(participant, eventId, 'Two');
      expect(await lastReadOf(eventId, participant)).toBe(second.sequence);
      expect(await lastReadOf(eventId, host)).toBe(first.sequence);

      // A state there already moves as well, past messages of others.
      await chat.sent(participant, eventId, 'Three');
      const fourth = await chat.sent(host, eventId, 'Four');
      expect(fourth.sequence).toBe(4);
      expect(await lastReadOf(eventId, host)).toBe(4);
      expect(await lastReadOf(eventId, participant)).toBe(3);
    });

    it(`takes ${MAX_CHARACTERS} characters, counted as Unicode code points, and refuses one more`, async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host);
      const longest = '🎲'.repeat(MAX_CHARACTERS);

      expectErrorEnvelope(await chat.send(host, eventId, `${longest}🎲`), { status: 400, code: null });
      expect(await storedMessages(eventId)).toEqual([]);

      const sent = await chat.sent(host, eventId, longest);
      expect((await storedMessage(sent.id)).body).toBe(longest);

      expectErrorEnvelope(await chat.edit(host, eventId, sent.id, `${longest}🎲`), { status: 400, code: null });
      expect((await storedMessage(sent.id)).body).toBe(longest);
    });

    // Postgres refuses a null character in text, and the global pipe's implicit
    // conversion would read a number as the text of its digits. Were a reply's
    // or an occurrence's id read so, it would be looked up and answered with
    // the code of one not found, so each refusal must be the pipe's own, which
    // carries no code.
    it('refuses a null character in the text and in each id, and any of them that is not a string', async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host);
      const message = await chat.sent(host, eventId, 'Plain');
      const nul = 'a\u0000b';

      const refused = [
        await chat.send(host, eventId, nul),
        await chat.send(host, eventId, { body: 'Plain', clientRequestId: nul }),
        await chat.send(host, eventId, { body: 'Plain', replyToId: nul }),
        await chat.send(host, eventId, { body: 'Plain', occurrenceId: nul }),
        await chat.send(host, eventId, { body: 5 }),
        await chat.send(host, eventId, { body: 'Plain', clientRequestId: 5 }),
        await chat.send(host, eventId, { body: 'Plain', replyToId: 5 }),
        await chat.send(host, eventId, { body: 'Plain', occurrenceId: 5 }),
        await chat.send(host, eventId, {}),
        await chat.edit(host, eventId, message.id, nul),
      ];
      for (const response of refused) {
        expectErrorEnvelope(response, { status: 400, code: null });
      }

      expect((await storedMessages(eventId)).map(({ body }) => body)).toEqual(['Plain']);

      // Control: the same requests without one, and an id a string.
      await chat.send(host, eventId, { body: 'ab', clientRequestId: '5', replyToId: message.id }).expect(201);
      await chat.edit(host, eventId, message.id, 'ab').expect(200);
    });

    it('refuses a message with nothing left to show, on a send and on an edit', async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host);
      const message = await chat.sent(host, eventId, 'Something');

      for (const empty of ['', '  \n ', '![](https://tracker.example/pixel.png)']) {
        for (const response of [
          await chat.send(host, eventId, empty),
          await chat.edit(host, eventId, message.id, empty),
        ]) {
          expectErrorEnvelope(response, { status: 400, code: 'EVENT_CHAT_MESSAGE_EMPTY' });
        }
      }

      expect((await storedMessages(eventId)).map(({ body }) => body)).toEqual(['Something']);
    });
  });

  describe('what is stored', () => {
    /** Text holding what a chat message may not: images, HTML and a link to run. */
    const hostileText = (marker: string) =>
      [
        `${marker} ![a cat](https://tracker.example/pixel.png) and ![a dog][pixel]`,
        `<b onclick="steal()">bold</b> then [press](javascript:steal()) or [rules](https://example.com/rules)`,
        `<div><img src="https://tracker.example/pixel.png" alt="a bird"><script>steal()</script></div>`,
        '[pixel]: https://tracker.example/pixel.png',
      ].join('\n\n');

    /** Fails if the stored text holds an image, a tag or a `javascript:` link, or has lost the words around them. */
    const expectReduced = (stored: string | null, marker: string) => {
      expect(stored).not.toMatch(/!\[/);
      expect(stored).not.toMatch(/<[a-z/!]/i);
      expect(stored).not.toMatch(/javascript:/i);
      expect(stored).not.toMatch(/tracker\.example/);
      expect(stored).not.toMatch(/onclick/);

      for (const kept of [marker, 'a cat', 'a dog', 'bold', 'press', 'a bird', '[rules](https://example.com/rules)']) {
        expect(stored).toContain(kept);
      }
    };

    it('holds no image, no raw HTML and no javascript: link, sent or edited in', async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host);
      const [sentMarker, editedMarker] = [freshMarker(), freshMarker()];

      const sent = await chat.sent(host, eventId, hostileText(sentMarker));
      expectReduced((await storedMessage(sent.id)).body, sentMarker);
      expect(sent.body).toBe((await storedMessage(sent.id)).body);

      const edited = await chat.edited(host, eventId, sent.id, hostileText(editedMarker));
      expectReduced((await storedMessage(sent.id)).body, editedMarker);
      expect(edited.body).toBe((await storedMessage(sent.id)).body);
      expect(edited.body).not.toContain(sentMarker);
    });

    it('keeps a mention of someone who can read the chat, and makes plain text of any other', async () => {
      const host = await actors.user();
      const [reader, declined, removed, stranger] = await Promise.all([
        actors.user(),
        actors.user(),
        actors.user(),
        actors.user(),
      ]);
      const admin = await actors.admin();
      const eventId = await createdEventId(host, {
        policy: {
          chatReadAccess: EventChatAccess.MaybeOrAttending,
          chatPostAccess: EventChatAccess.MaybeOrAttending,
        },
      });
      await inviteAndAccept(baseUrl, host, reader, eventId);
      const { attendeeId: declinedId } = await inviteAndAccept(baseUrl, host, declined, eventId);
      const { attendeeId: removedId } = await inviteAndAccept(baseUrl, host, removed, eventId);
      await db.client.eventAttendee.update({
        where: { id: declinedId },
        data: { status: EventParticipationStatus.NotAttending },
      });
      await chat.removeAttendee(host, eventId, removedId).expect(200);

      const text = [
        `<@${reader.user.id}|A name they chose>`,
        `<@${declined.user.id}|Declined>`,
        `<@${removed.user.id}|Removed>`,
        `<@${stranger.user.id}|Stranger>`,
        `<@${admin.user.id}|Admin>`,
        `<@${stranger.user.id}>`,
      ].join(', ');
      const stored = `<@${reader.user.id}>, @Declined, @Removed, @Stranger, @Admin, @${stranger.user.id}`;

      const sent = await chat.sent(host, eventId, text);
      expect((await storedMessage(sent.id)).body).toBe(stored);
      // The label a message was sent with is never what names the user.
      expect(sent.mentions).toEqual([
        expect.objectContaining({ userId: reader.user.id, username: reader.user.username }),
      ]);

      // Control: the one the RSVP kept out is mentioned once it admits them.
      await db.client.eventAttendee.update({
        where: { id: declinedId },
        data: { status: EventParticipationStatus.Maybe },
      });
      const edited = await chat.edited(host, eventId, sent.id, text);
      expect((await storedMessage(sent.id)).body).toBe(
        `<@${reader.user.id}>, <@${declined.user.id}>, @Removed, @Stranger, @Admin, @${stranger.user.id}`,
      );
      expect(edited.mentions.map(({ userId }) => userId)).toEqual([reader.user.id, declined.user.id]);
    });

    // Code is stored as sent and names nobody, so no answer may list as
    // mentioned a user whose id it spells, one who can't read the chat least
    // of all (#1545). The block names a reader no text outside it does, so a
    // mention read from it can't hide behind the one that is kept.
    it('mentions nobody whose id code spells, in the answer to the send or in the history', async () => {
      const host = await actors.user();
      const [reader, declined, fenced] = await Promise.all([actors.user(), actors.user(), actors.user()]);
      const eventId = await createdEventId(host);
      await inviteAndAccept(baseUrl, host, reader, eventId);
      await inviteAndAccept(baseUrl, host, fenced, eventId);
      const { attendeeId: declinedId } = await inviteAndAccept(baseUrl, host, declined, eventId);
      await db.client.eventAttendee.update({
        where: { id: declinedId },
        data: { status: EventParticipationStatus.NotAttending },
      });

      const text = `Ping \`<@${declined.user.id}>\` and <@${reader.user.id}>\n\n\`\`\`\n<@${fenced.user.id}>\n\`\`\``;

      const sent = await chat.sent(host, eventId, text);
      expect((await storedMessage(sent.id)).body).toBe(text);
      expect(sent.mentions.map(({ userId }) => userId)).toEqual([reader.user.id]);

      const { messages } = await chat.page(host, eventId);
      expect(messages.map(({ id, mentions }) => [id, mentions.map(({ userId }) => userId)])).toEqual([
        [sent.id, [reader.user.id]],
      ]);
    });

    it(`mentions up to ${MAX_MENTIONS} users, each counted once, and refuses one more`, async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host);
      const attendees = await Promise.all(Array.from({ length: MAX_MENTIONS + 1 }, () => actors.user()));

      for (const { user } of attendees) {
        await arrangeAttendee(db.client, { eventId, userId: user.id });
      }

      const tokens = attendees.map(({ user }) => `<@${user.id}>`);
      const twenty = [...tokens.slice(0, MAX_MENTIONS), tokens[0]].join(' ');
      const tooMany = tokens.join(' ');

      const refusal = await chat.send(host, eventId, tooMany);
      expectErrorEnvelope(refusal, { status: 400, code: 'EVENT_CHAT_TOO_MANY_MENTIONS' });
      expect(refusal.body.max).toBe(MAX_MENTIONS);
      expect(await storedMessages(eventId)).toEqual([]);

      const sent = await chat.sent(host, eventId, twenty);
      expect((await storedMessage(sent.id)).body).toBe(twenty);
      expect(sent.mentions.map(({ userId }) => userId)).toEqual(
        attendees.slice(0, MAX_MENTIONS).map(({ user }) => user.id),
      );

      expectErrorEnvelope(await chat.edit(host, eventId, sent.id, tooMany), {
        status: 400,
        code: 'EVENT_CHAT_TOO_MANY_MENTIONS',
      });
      expect((await storedMessage(sent.id)).body).toBe(twenty);
    });

    it('erases a deleted message: no text in its row, nor in any answer, the replies to it included', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const marker = freshMarker();
      const clientRequestId = freshKey();
      const keyed = { body: `Before ${marker} after`, clientRequestId };
      const original = await chat.sent(participant, eventId, keyed);
      const reply = await chat.sent(host, eventId, { body: 'A reply', replyToId: original.id });

      const readings = async () => [
        await chat.history(host, eventId).expect(200),
        await chat.history(participant, eventId).expect(200),
        await chat.history(host, eventId, { after: 0 }).expect(200),
        await chat.history(host, eventId, { after: original.sequence }).expect(200),
        await chat.history(host, eventId, { before: reply.sequence }).expect(200),
      ];

      // Control: each reading holds the text, in the message or in its reply.
      expect((await readings()).map(({ text }) => text.includes(marker))).toEqual([true, true, true, true, true]);
      expect(reply.replyTo?.body).toBe(keyed.body);

      const removal = await chat.delete(participant, eventId, original.id).expect(200);

      const row = await storedMessage(original.id);
      expect(row.body).toBeNull();
      expect(row.deletedAt).not.toBeNull();
      expect(await db.client.eventChatMessage.count({ where: { body: { contains: marker } } })).toBe(0);

      const placeholder = chatMessageEnvelope(removal, 'DELETE /api/events/:eventId/chat/messages/:messageId');
      expect(placeholder).toEqual({ ...original, body: null, deletedAt: row.deletedAt?.toISOString(), revision: 2 });

      const after = [
        ...(await readings()),
        removal,
        // The send repeated answers the message as it stands, not as it was.
        await chat.send(participant, eventId, keyed).expect(201),
        await chat.send(host, eventId, { body: 'A late reply', replyToId: original.id }).expect(201),
        await chat.delete(participant, eventId, original.id).expect(200),
        await chat.edit(participant, eventId, original.id, 'Too late'),
      ];
      expect(after.map(({ text }) => text.includes(marker))).toEqual(after.map(() => false));
      expectErrorEnvelope(after[after.length - 1], { status: 409, code: 'EVENT_CHAT_MESSAGE_DELETED' });

      // Its place and the replies to it stay.
      const { messages } = await chat.page(host, eventId, { after: 0 });
      expect(messages[0]).toEqual(placeholder);
      const quote = {
        id: original.id,
        sequence: 1,
        revision: 2,
        body: null,
        author: original.author,
        deletedAt: placeholder.deletedAt,
      };
      expect(messages.slice(1).map(({ replyTo }) => replyTo)).toEqual([quote, quote]);
    });

    // A client keeps whichever copy of a message has the higher revision
    // (#1546), so every change must count, and nothing else may.
    it("counts a message's revisions, and not an edit that changes nothing (#1546)", async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host);
      const stored = async (id: string) => (await storedMessage(id)).revision;

      const sent = await chat.sent(host, eventId, 'first');
      expect([sent.revision, await stored(sent.id)]).toEqual([1, 1]);

      const edited = await chat.edited(host, eventId, sent.id, 'second');
      expect([edited.revision, await stored(sent.id)]).toEqual([2, 2]);

      const unchanged = await chat.edited(host, eventId, sent.id, 'second');
      expect([unchanged.revision, await stored(sent.id)]).toEqual([2, 2]);

      const reply = await chat.sent(host, eventId, { body: 'a reply', replyToId: sent.id });
      expect(reply.replyTo?.revision).toBe(2);

      const deleted = chatMessageEnvelope(
        await chat.delete(host, eventId, sent.id).expect(200),
        'DELETE /api/events/:eventId/chat/messages/:messageId',
      );
      expect([deleted.revision, await stored(sent.id)]).toEqual([3, 3]);

      // A delete repeated writes nothing, so it counts nothing.
      await chat.delete(host, eventId, sent.id).expect(200);
      expect(await stored(sent.id)).toBe(3);

      const { messages } = await chat.page(host, eventId, { after: sent.sequence });
      expect(messages.map(({ replyTo }) => replyTo?.revision)).toEqual([3]);
      expect(await stored(reply.id)).toBe(1);
    });
  });

  describe('the order of the chat', () => {
    it('gives two concurrent sends consecutive numbers', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const opening = await chat.sent(host, eventId, 'Opening');

      const { answers, waitedOn } = await queued({
        lock: { sql: 'SELECT event_id FROM event_chat_counters WHERE event_id = $1 FOR UPDATE', params: [eventId] },
        first: () => chat.send(host, eventId, 'From the host'),
        second: () => chat.send(participant, eventId, 'From the participant'),
      });

      expect(answers.map(({ status }) => status)).toEqual([201, 201]);
      const sent = answers.map((answer) => chatMessageEnvelope(answer, 'POST a concurrent message'));
      expect(sequencesOf(sent).sort((a, b) => a - b)).toEqual([opening.sequence + 1, opening.sequence + 2]);

      expect((await storedMessages(eventId)).map(({ id, sequence }) => ({ id, sequence }))).toEqual(
        [opening, ...sent].map(({ id, sequence }) => ({ id, sequence })).sort((a, b) => a.sequence - b.sequence),
      );

      // Both had reached the counter, so neither had a number yet.
      expect(waitedOn).toEqual([
        expect.stringMatching(/event_chat_counters/),
        expect.stringMatching(/event_chat_counters/),
      ]);
    });

    it('reads every number once, catching up by `after` while messages are sent and deleted', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const opening: ChatMessageWire[] = [];
      for (const body of ['One', 'Two', 'Three', 'Four', 'Five']) {
        opening.push(await chat.sent(host, eventId, body));
      }

      /** What happens once each page is read, before the next: sends at the end, and a delete behind the reader. */
      const meanwhile = [
        () => chat.send(participant, eventId, 'Six').expect(201),
        async () => {
          await chat.delete(host, eventId, opening[0].id).expect(200);
          await chat.send(host, eventId, 'Seven').expect(201);
        },
        () => chat.send(participant, eventId, 'Eight').expect(201),
      ];
      // And one deleted ahead of the reader, which keeps its place.
      await chat.delete(host, eventId, opening[4].id).expect(200);

      const read: number[] = [];
      let hasMore = true;
      for (let page = 0; hasMore && page < 20; page += 1) {
        const { messages, pagination } = await chat.page(participant, eventId, { after: read.at(-1) ?? 0, limit: 2 });
        read.push(...sequencesOf(messages));
        hasMore = pagination.hasMore;
        await meanwhile[page]?.();
      }

      expect(hasMore).toBe(false);
      expect(read).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect((await chat.page(participant, eventId, { after: 8 })).messages).toEqual([]);
    });

    // A send that has its number and has not committed would be skipped for
    // good if a later number could be read first (#1545).
    it('shows no later message before one still being sent, so a reader catching up skips neither', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const opening = [await chat.sent(host, eventId, 'One'), await chat.sent(participant, eventId, 'Two')];
      const { id: hostAttendeeId } = await db.client.eventAttendee.findUniqueOrThrow({
        where: { eventId_userId: { eventId, userId: host.user.id } },
        select: { id: true },
      });
      let read = sequencesOf((await chat.page(participant, eventId, { after: 0 })).messages);
      expect(read).toEqual(sequencesOf(opening));

      // The host's send takes its number and writes its message, then waits
      // for the chat state it moves last. The participant's waits behind it.
      const { answers, waitedOn } = await queued({
        lock: { sql: 'SELECT id FROM event_chat_states WHERE attendee_id = $1 FOR UPDATE', params: [hostAttendeeId] },
        first: () => chat.send(host, eventId, 'Three'),
        second: () => chat.send(participant, eventId, 'Four'),
        meanwhile: async () => {
          const { messages, pagination } = await chat.page(participant, eventId, { after: read.at(-1) });
          expect(messages).toEqual([]);
          expect(pagination.hasMore).toBe(false);
        },
      });
      expect(answers.map(({ status }) => status)).toEqual([201, 201]);

      read = [...read, ...sequencesOf((await chat.page(participant, eventId, { after: read.at(-1) })).messages)];
      expect(read).toEqual([1, 2, 3, 4]);

      expect(waitedOn).toEqual([
        expect.stringMatching(/event_chat_states/),
        expect.stringMatching(/event_chat_counters/),
      ]);
    });

    it('reads the newest first, and back through `before`, and refuses both cursors at once', async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host);
      for (const body of ['One', 'Two', 'Three', 'Four', 'Five']) {
        await chat.sent(host, eventId, body);
      }

      const newest = await chat.page(host, eventId, { limit: 2 });
      expect(sequencesOf(newest.messages)).toEqual([5, 4]);
      expect(newest.pagination).toEqual({ hasMore: true, limit: 2 });

      const older = await chat.page(host, eventId, { before: 4, limit: 2 });
      expect(sequencesOf(older.messages)).toEqual([3, 2]);
      expect(older.pagination.hasMore).toBe(true);

      const oldest = await chat.page(host, eventId, { before: 2, limit: 2 });
      expect(sequencesOf(oldest.messages)).toEqual([1]);
      expect(oldest.pagination.hasMore).toBe(false);

      // A last page filled to its limit has nothing after it.
      const last = await chat.page(host, eventId, { after: 3, limit: 2 });
      expect(sequencesOf(last.messages)).toEqual([4, 5]);
      expect(last.pagination).toEqual({ hasMore: false, limit: 2 });

      expect((await chat.page(host, eventId)).pagination).toEqual({ hasMore: false, limit: 25 });

      expectErrorEnvelope(await chat.history(host, eventId, { after: 1, before: 4 }), {
        status: 400,
        code: 'EVENT_CHAT_CURSOR_CONFLICT',
      });
      for (const query of [{ limit: 101 }, { before: 0 }, { after: -1 }, { after: 1.5 }]) {
        expectErrorEnvelope(await chat.history(host, eventId, query), { status: 400, code: null });
      }

      // Control: the largest page.
      expect((await chat.page(host, eventId, { limit: 100 })).pagination.limit).toBe(100);
    });
  });

  describe('a send repeated with its client request id', () => {
    it('answers the message already sent, as it stands now, and writes nothing, after a cancel too', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const clientRequestId = freshKey();
      const sent = await chat.sent(participant, eventId, { body: 'Once', clientRequestId });
      const repeat = () => chat.sent(participant, eventId, { body: 'Not this text', clientRequestId });

      expect(await repeat()).toEqual(sent);

      // A later message moves how far they have read, and a repeat leaves it.
      const later = await chat.sent(participant, eventId, 'Later');
      const edited = await chat.edited(participant, eventId, sent.id, 'Once, edited');
      expect(await repeat()).toEqual(edited);
      expect(await lastReadOf(eventId, participant)).toBe(later.sequence);

      await chat.transition(host, eventId, 'cancel').expect(200);
      // Control: no one may send any more.
      expectErrorEnvelope(await chat.send(participant, eventId, 'A new one'), {
        status: 403,
        code: 'EVENT_CHAT_READ_ONLY',
      });
      expect(await repeat()).toEqual(edited);

      expect(sequencesOf(await storedMessages(eventId))).toEqual([1, 2]);
    });

    it('is another send in another event, and for another author', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const otherEventId = await createdEventId(host);
      await inviteAndAccept(baseUrl, host, participant, otherEventId);
      const clientRequestId = freshKey();
      const sent = await chat.sent(participant, eventId, { body: 'Here', clientRequestId });

      const elsewhere = await chat.sent(participant, otherEventId, { body: 'There', clientRequestId });
      const anothers = await chat.sent(host, eventId, { body: 'From the host', clientRequestId });

      expect(new Set([sent.id, elsewhere.id, anothers.id]).size).toBe(3);
      expect(elsewhere).toMatchObject({ body: 'There', eventId: otherEventId, sequence: 1, clientRequestId });
      expect(anothers).toMatchObject({ body: 'From the host', eventId, sequence: 2, clientRequestId });

      // Control: in its own event, for its own author, it is a repeat.
      expect(await chat.sent(participant, eventId, { body: 'Again', clientRequestId })).toEqual(sent);
    });

    it('answers 404 to an author removed since, and none of their message', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const marker = freshMarker();
      const keyed = { body: marker, clientRequestId: freshKey() };
      await chat.sent(participant, eventId, keyed);

      // Control: until then the repeat answers the message.
      expect((await chat.send(participant, eventId, keyed).expect(201)).text).toContain(marker);

      await chat.removeAttendee(host, eventId, attendeeId).expect(200);

      const repeated = await chat.send(participant, eventId, { ...keyed, body: 'Something else' });
      expectErrorEnvelope(repeated, { status: 404, code: 'EVENT_CHAT_NOT_FOUND' });
      expect(repeated.text).not.toContain(marker);
      expect(await storedMessages(eventId)).toHaveLength(1);
    });

    it('sends one message, under one number, when both attempts are in flight at once', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      await chat.sent(host, eventId, 'Opening');
      const keyed = { body: 'Once', clientRequestId: freshKey() };

      // Both have looked the key up and found nothing once both wait for a
      // number, so only the database's unique key stands between them.
      const { answers, waitedOn } = await queued({
        lock: { sql: 'SELECT event_id FROM event_chat_counters WHERE event_id = $1 FOR UPDATE', params: [eventId] },
        first: () => chat.send(participant, eventId, keyed),
        second: () => chat.send(participant, eventId, keyed),
      });

      expect(answers.map(({ status }) => status)).toEqual([201, 201]);
      const [first, second] = answers.map((answer) => chatMessageEnvelope(answer, 'POST a message sent twice at once'));
      expect(second).toEqual(first);
      expect(sequencesOf(await storedMessages(eventId))).toEqual([1, 2]);

      // The one that lost gave its number back.
      expect((await chat.sent(host, eventId, 'Next')).sequence).toBe(3);

      expect(waitedOn).toEqual([
        expect.stringMatching(/event_chat_counters/),
        expect.stringMatching(/event_chat_counters/),
      ]);
    });
  });

  // A send reads who may post, and who of the mentioned may read, before its
  // transaction and again under its locks. The first read lets each send here
  // through: the other request has done its work and not committed, so only
  // the second can refuse the send, or change what it stores. The edit is
  // refused by its own write, which no longer finds the message standing
  // (#1545).
  describe('a write queued behind what would refuse or change it', () => {
    /** The statement a chat write takes its author's attendee row with, and the one it takes the event's with. */
    const SHARES_THE_ATTENDEE = /FROM event_attendees WHERE event_id = \$1 AND user_id = \$2 FOR SHARE/;
    const SHARES_THE_EVENT = /FROM events WHERE id = \$1 FOR SHARE/;

    it('refuses a send behind its author being removed, and writes nothing', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await chat.sent(participant, eventId, 'While on the event');
      const before = await storedMessages(eventId);

      // The removal marks the attendee removed, then waits to delete their role.
      const { answers, waitedOn } = await queued({
        lock: {
          sql: 'SELECT id FROM event_attendee_roles WHERE event_attendee_id = $1 FOR UPDATE',
          params: [attendeeId],
        },
        first: () => chat.removeAttendee(host, eventId, attendeeId),
        second: () => chat.send(participant, eventId, 'Too late'),
      });

      const [removal, send] = answers;
      expect(removal.status).toBe(200);
      expectErrorEnvelope(send, { status: 404, code: 'EVENT_CHAT_NOT_FOUND' });
      expect(await storedMessages(eventId)).toEqual(before);
      expect(await lastReadOf(eventId, participant)).toBe(1);

      // The removal was under way and not committed, and the send waited for it at its author's row.
      expect(waitedOn).toEqual([
        expect.stringMatching(/event_attendee_roles/),
        expect.stringMatching(SHARES_THE_ATTENDEE),
      ]);
    });

    it.each([
      ['turns the chat off', { chatEnabled: false }, 'EVENT_CHAT_OFF'],
      ['narrows who may post', { chatPostAccess: EventChatAccess.Attending }, 'EVENT_CHAT_POST_NOT_ALLOWED'],
    ])('refuses a send behind a policy edit that %s, and writes nothing', async (_edit, patch, code) => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await db.client.eventAttendee.update({
        where: { id: attendeeId },
        data: { status: EventParticipationStatus.Maybe },
      });
      await chat.sent(participant, eventId, 'While they might');
      const before = await storedMessages(eventId);

      // The edit has taken the event's row, then waits to write the policy's.
      const { answers, waitedOn } = await queued({
        lock: { sql: 'SELECT id FROM event_policies WHERE event_id = $1 FOR UPDATE', params: [eventId] },
        first: () => chat.setPolicy(host, eventId, patch),
        second: () => chat.send(participant, eventId, 'Too late'),
      });

      const [edit, send] = answers;
      expect(edit.status).toBe(200);
      expectErrorEnvelope(send, { status: 403, code });
      expect(await storedMessages(eventId)).toEqual(before);

      // The edit was under way and not committed, and the send waited for it at the event's row.
      expect(waitedOn).toEqual([expect.stringMatching(/event_policies/), expect.stringMatching(SHARES_THE_EVENT)]);
    });

    it('stores no mention of someone a policy edit ahead of the send keeps from reading', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await db.client.eventAttendee.update({
        where: { id: attendeeId },
        data: { status: EventParticipationStatus.Maybe },
      });
      const text = `Ask <@${participant.user.id}|Name>`;

      // Control: while they read the chat, the mention is kept.
      const kept = await chat.sent(host, eventId, text);
      expect((await storedMessage(kept.id)).body).toBe(`Ask <@${participant.user.id}>`);

      // The edit has taken the event's row, then waits to write the policy's.
      const { answers, waitedOn } = await queued({
        lock: { sql: 'SELECT id FROM event_policies WHERE event_id = $1 FOR UPDATE', params: [eventId] },
        first: () =>
          chat.setPolicy(host, eventId, {
            chatReadAccess: EventChatAccess.Attending,
            chatPostAccess: EventChatAccess.Attending,
          }),
        second: () => chat.send(host, eventId, text),
      });

      const [edit, send] = answers;
      expect(edit.status).toBe(200);
      const sent = chatMessageEnvelope(send, 'POST a message that waited for a policy edit');
      expect((await storedMessage(sent.id)).body).toBe('Ask @Name');
      expect(sent.mentions).toEqual([]);

      // The edit was under way and not committed, and the send had read the participant as a reader.
      expect(waitedOn).toEqual([expect.stringMatching(/event_policies/), expect.stringMatching(SHARES_THE_EVENT)]);
    });

    it('refuses an edit behind a delete still open, and the message stays erased', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const [sentMarker, editedMarker] = [freshMarker(), freshMarker()];
      const { id: messageId } = await chat.sent(participant, eventId, sentMarker);

      // Both have found the message standing once both wait to write it.
      const { answers, waitedOn } = await queued({
        lock: { sql: 'SELECT id FROM event_chat_messages WHERE id = $1 FOR UPDATE', params: [messageId] },
        first: () => chat.delete(host, eventId, messageId),
        second: () => chat.edit(participant, eventId, messageId, editedMarker),
      });

      const [removal, edit] = answers;
      expect(removal.status).toBe(200);
      expectErrorEnvelope(edit, { status: 409, code: 'EVENT_CHAT_MESSAGE_DELETED' });

      expect(await storedMessage(messageId)).toMatchObject({ body: null, editedAt: null });
      const history = await chat.history(host, eventId).expect(200);
      expect(history.text).not.toContain(sentMarker);
      expect(history.text).not.toContain(editedMarker);

      // Each had passed every check in front of its write.
      expect(waitedOn).toEqual([
        expect.stringMatching(/UPDATE.*event_chat_messages/s),
        expect.stringMatching(/UPDATE.*event_chat_messages/s),
      ]);
    });

    // A client keeps the copy with the higher revision (#1546), so an edit
    // that finds its text stored by the edit it waited for counts nothing.
    it('counts one revision for two edits to the same text, the second waiting behind the first', async () => {
      const { participant, eventId } = await hostAndParticipant();
      const { id: messageId } = await chat.sent(participant, eventId, 'before');

      // Both have found the old text once both wait to write it.
      const { answers, waitedOn } = await queued({
        lock: { sql: 'SELECT id FROM event_chat_messages WHERE id = $1 FOR UPDATE', params: [messageId] },
        first: () => chat.edit(participant, eventId, messageId, 'after'),
        second: () => chat.edit(participant, eventId, messageId, 'after'),
      });

      const [first, second] = answers.map((answer, index) =>
        chatMessageEnvelope(answer, `PATCH an edit to the same text, ${index === 0 ? 'first' : 'second'}`),
      );
      expect([first.revision, second.revision]).toEqual([2, 2]);
      expect(await storedMessage(messageId)).toMatchObject({ body: 'after', revision: 2 });

      expect(waitedOn).toEqual([
        expect.stringMatching(/UPDATE.*event_chat_messages/s),
        expect.stringMatching(/UPDATE.*event_chat_messages/s),
      ]);
    });
  });

  describe('the audit log', () => {
    it("records a host removing a participant's message once, with none of its text", async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const marker = freshMarker();
      const message = await chat.sent(participant, eventId, marker);

      const { auditRows } = await auditRowsDuring(baseUrl, db.client, host, async () => {
        await chat.delete(host, eventId, message.id).expect(200);
        // Deleted already, so there is nothing to record.
        await chat.delete(host, eventId, message.id).expect(200);
      });
      expect(auditRows).toBe(1);

      const entries = await db.client.auditLog.findMany({ where: { subjectId: message.id } });
      const kept = { id: message.id, eventId, authorId: participant.user.id, sequence: message.sequence };
      const { deletedAt } = await storedMessage(message.id);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        event: 'event.chat.message_removed',
        action: 'update',
        subject: ResourceType.EventChatMessage,
        actorUserId: host.user.id,
        payload: { before: { ...kept, deletedAt: null }, after: { ...kept, deletedAt: deletedAt?.toISOString() } },
      });
      expect(JSON.stringify(entries)).not.toContain(marker);

      // Nor does any other row of the log hold it.
      const log = JSON.stringify(await db.client.auditLog.findMany());
      expect(log).toContain(message.id);
      expect(log).not.toContain(marker);
    });

    it("records nothing of an author's own send, edit and delete, a host's own included", async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const marker = freshMarker();

      for (const author of [participant, host]) {
        const { auditRows, result } = await auditRowsDuring(baseUrl, db.client, author, async () => {
          const { id } = await chat.sent(author, eventId, marker);
          await chat.edit(author, eventId, id, `${marker} edited`).expect(200);
          await chat.delete(author, eventId, id).expect(200);

          return id;
        });

        expect(auditRows).toBe(0);
        expect(await db.client.auditLog.count({ where: { subjectId: result } })).toBe(0);
      }

      // The host moderating is the one thing recorded, so the log is being written.
      const theirs = await chat.sent(participant, eventId, marker);
      const { auditRows } = await auditRowsDuring(baseUrl, db.client, host, () =>
        chat.delete(host, eventId, theirs.id).expect(200),
      );
      expect(auditRows).toBe(1);
      expect(JSON.stringify(await db.client.auditLog.findMany())).not.toContain(marker);
    });
  });
});
