import { ResourceType, SystemRole } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import { withBarrier } from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { auditRowsDuring } from './event-audit';
import { fire, queued, REQUEST_REACHES_LOCK_MS } from './event-chat-queue';
import { createEventChatClient, freshMarker } from './event-chat-request';
import { hoursFromNow } from './event-fixtures';
import type { AssignableAttendeeRole } from './event-join';
import { inviteAndAccept } from './event-join';
import { attendeesPath, createEventClient } from './event-request';
import { attendeeEnvelope } from './event-wire';

/** How long the audit listener may take to write its row after the request has answered. */
const AUDIT_ROW_LANDS_MS = 5_000;

/**
 * The host mute, over the real routes and a real database (#1552): who may set
 * and lift one, what it does to the attendee it is on, what it leaves in the
 * audit log, and what two attendees who moderate the chat, acting at once, do
 * to each other.
 *
 * What is stored is read from the chat state's own row, through the suite's own
 * database client. Where two requests meet, a barrier holds a row one of them
 * needs, and the test goes on once the database says both are waiting.
 */
describe('the host mute (#1552)', () => {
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

  /** The host mute as the attendee's chat state holds it, or `null` while they have no chat state. */
  const storedMute = async (attendeeId: string) => {
    const state = await db.client.eventChatState.findUnique({
      where: { attendeeId },
      select: { hostMutedAt: true, hostMutedUntil: true },
    });

    return state;
  };

  /** An event of a new host's, with a participant who accepted an invite to it. */
  const hostAndParticipant = async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const eventId = await createdEventId(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);

    return { host, participant, eventId, attendeeId };
  };

  /** Someone who accepted an invite to the event, offering `role`. */
  const attendeeAs = async (host: AuthenticatedActor, eventId: string, role: AssignableAttendeeRole) => {
    const actor = await actors.user();
    const { attendeeId } = await inviteAndAccept(baseUrl, host, actor, eventId, role);

    return { actor, attendeeId };
  };

  /** The host's own attendee row on the event they created. */
  const hostAttendeeId = async (host: AuthenticatedActor, eventId: string): Promise<string> =>
    (await db.client.eventAttendee.findFirstOrThrow({ where: { eventId, userId: host.user.id } })).id;

  /** The audit entries of one attendee's host mute, oldest first, once `count` have landed. */
  const auditEntriesOf = async (attendeeId: string, count: number) => {
    const deadline = Date.now() + AUDIT_ROW_LANDS_MS;
    const entries = () =>
      db.client.auditLog.findMany({
        where: { subjectId: attendeeId, event: { startsWith: 'event.chat.host_' } },
        orderBy: { occurredAt: 'asc' },
      });

    while ((await entries()).length < count && Date.now() < deadline) {
      await sleep(50);
    }

    return entries();
  };

  describe('who may use the routes', () => {
    const routes = {
      list: (who: AuthenticatedActor, eventId: string) => chat.mutes(who, eventId),
      mute: (who: AuthenticatedActor, eventId: string, attendeeId: string) => chat.mute(who, eventId, attendeeId),
      unmute: (who: AuthenticatedActor, eventId: string, attendeeId: string) => chat.unmute(who, eventId, attendeeId),
    };

    it.each([
      ['a participant', SystemRole.EventParticipant],
      ['an event organizer', SystemRole.EventOrganizer],
      ['a spectator', SystemRole.EventSpectator],
    ] as const)('refuses %s all three routes, who does not moderate the chat', async (_who, role) => {
      const { host, eventId, attendeeId } = await hostAndParticipant();
      const { actor } = await attendeeAs(host, eventId, role);

      for (const answer of [
        await routes.list(actor, eventId),
        await routes.mute(actor, eventId, attendeeId),
        await routes.unmute(actor, eventId, attendeeId),
      ]) {
        expectErrorEnvelope(answer, { status: 403, code: 'EVENT_CHAT_MUTE_NOT_ALLOWED' });
      }

      expect(await storedMute(attendeeId)).toBeNull();
    });

    it.each([
      ['the Owner', () => actors.owner()],
      ['an Admin', () => actors.admin()],
      ['a Moderator', () => actors.moderator()],
    ])(
      'refuses %s who does not attend, all three routes, as it refuses their chat (ADR 0009)',
      async (_who, elevatedUser) => {
        // First: the Owner is minted only while no one holds a role.
        const elevated = await elevatedUser();
        const { host, eventId, attendeeId } = await hostAndParticipant();

        for (const answer of [
          await routes.list(elevated, eventId),
          await routes.mute(elevated, eventId, attendeeId),
          await routes.unmute(elevated, eventId, attendeeId),
        ]) {
          expectErrorEnvelope(answer, { status: 404, code: 'EVENT_CHAT_NOT_FOUND' });
        }

        // Control: the host sets and lists it.
        await chat.muted(host, eventId, attendeeId);
        expect((await chat.mutesHolding(host, eventId)).map((mute) => mute.attendeeId)).toEqual([attendeeId]);
      },
    );

    it('refuses an attendee a host has removed, and one who is no attendee of the event', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await chat.removeAttendee(host, eventId, attendeeId).expect(200);
      const stranger = await actors.user();

      for (const who of [participant, stranger]) {
        expectErrorEnvelope(await routes.list(who, eventId), { status: 404, code: 'EVENT_CHAT_NOT_FOUND' });
        expectErrorEnvelope(await routes.mute(who, eventId, attendeeId), { status: 404, code: 'EVENT_CHAT_NOT_FOUND' });
      }
    });

    it('lets a host, a co-host and an event moderator list, set and lift a host mute', async () => {
      const { host, eventId, attendeeId } = await hostAndParticipant();
      const coHost = await attendeeAs(host, eventId, SystemRole.EventCoHost);
      const eventModerator = await attendeeAs(host, eventId, SystemRole.EventModerator);

      for (const caller of [host, coHost.actor, eventModerator.actor]) {
        const muted = await chat.muted(caller, eventId, attendeeId);
        expect(muted.attendeeId).toBe(attendeeId);
        expect((await chat.mutesHolding(caller, eventId)).map((mute) => mute.attendeeId)).toEqual([attendeeId]);

        await chat.unmuted(caller, eventId, attendeeId);
        expect(await chat.mutesHolding(caller, eventId)).toEqual([]);
      }
    });
  });

  describe('setting one', () => {
    it('answers the host mute, and keeps it on the attendee’s chat state', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const until = new Date(Date.now() + 3_600_000);

      const muted = await chat.muted(host, eventId, attendeeId, { until: until.toISOString() });

      const stored = await storedMute(attendeeId);
      expect(stored?.hostMutedUntil).toEqual(until);
      expect(muted).toMatchObject({
        attendeeId,
        mutedAt: stored?.hostMutedAt?.toISOString(),
        mutedUntil: until.toISOString(),
        user: { id: participant.user.id, username: expect.any(String) },
      });
    });

    it.each([[{}], [{ until: null }]])('holds until it is lifted for the body %j', async (body) => {
      const { host, eventId, attendeeId } = await hostAndParticipant();

      const muted = await chat.muted(host, eventId, attendeeId, body);

      expect(muted.mutedUntil).toBeNull();
      expect(await storedMute(attendeeId)).toMatchObject({ hostMutedUntil: null, hostMutedAt: expect.any(Date) });
    });

    it('refuses an end that is not ahead with 400 EVENT_CHAT_MUTE_END_PAST, and a malformed one', async () => {
      const { host, eventId, attendeeId } = await hostAndParticipant();

      for (const until of [hoursFromNow(-1), new Date().toISOString()]) {
        expectErrorEnvelope(await chat.mute(host, eventId, attendeeId, { until }), {
          status: 400,
          code: 'EVENT_CHAT_MUTE_END_PAST',
        });
      }

      // An ISO 8601 week date passes the format check but is no date `Date` reads; it answered 500.
      for (const until of ['tomorrow', '2999-01-01', 5, '2999-W51-1T12:00Z']) {
        expectErrorEnvelope(await chat.mute(host, eventId, attendeeId, { until }), { status: 400, code: null });
      }

      expect(await storedMute(attendeeId)).toBeNull();
    });

    it('refuses an attendee who is not on the event, one removed, one of another event and a guest, with 404 EVENT_CHAT_ATTENDEE_NOT_FOUND', async () => {
      const { host, eventId, attendeeId } = await hostAndParticipant();
      const removed = await attendeeAs(host, eventId, SystemRole.EventParticipant);
      await chat.removeAttendee(host, eventId, removed.attendeeId).expect(200);
      const other = await hostAndParticipant();
      const guestId = attendeeEnvelope(
        await request(baseUrl)
          .post(attendeesPath(eventId))
          .set(host.headers)
          .send({ guestName: 'Gus', guestEmail: `e2e-mute-${randomUUID().slice(0, 8)}@example.com` })
          .expect(201),
        'POST /api/events/:eventId/attendees as the host',
      ).id;

      const notFound = [randomUUID(), removed.attendeeId, other.attendeeId, guestId];

      for (const target of notFound) {
        for (const answer of [await chat.mute(host, eventId, target), await chat.unmute(host, eventId, target)]) {
          expectErrorEnvelope(answer, { status: 404, code: 'EVENT_CHAT_ATTENDEE_NOT_FOUND' });
        }
      }

      // Control: the same host mutes a participant.
      await chat.muted(host, eventId, attendeeId);
    });

    it('refuses a host, a co-host and an event moderator as the target with 409, the caller included', async () => {
      const { host, eventId } = await hostAndParticipant();
      const coHost = await attendeeAs(host, eventId, SystemRole.EventCoHost);
      const eventModerator = await attendeeAs(host, eventId, SystemRole.EventModerator);
      const hostId = await hostAttendeeId(host, eventId);

      const targets = [hostId, coHost.attendeeId, eventModerator.attendeeId];

      // An event moderator can't give the host a host mute, who is the one who made them.
      for (const target of targets) {
        for (const answer of [
          await chat.mute(eventModerator.actor, eventId, target),
          await chat.mute(host, eventId, target),
          await chat.unmute(coHost.actor, eventId, target),
        ]) {
          expectErrorEnvelope(answer, { status: 409, code: 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE' });
        }
      }

      for (const target of targets) {
        expect(await storedMute(target)).toBeNull();
      }
    });

    it('writes and records nothing for the same host mute again, and changes only the end for a new one', async () => {
      const { host, eventId, attendeeId } = await hostAndParticipant();
      const first = new Date(Date.now() + 3_600_000);
      const second = new Date(Date.now() + 7_200_000);

      const set = await chat.muted(host, eventId, attendeeId, { until: first.toISOString() });
      const before = await storedMute(attendeeId);

      const { auditRows } = await auditRowsDuring(baseUrl, db.client, host, async () => {
        // The same again: nothing is written, nothing is emitted.
        const again = await chat.muted(host, eventId, attendeeId, { until: first.toISOString() });
        expect(again).toEqual(set);
        expect(await storedMute(attendeeId)).toEqual(before);

        // A new end keeps when it was set, and is recorded once.
        const changed = await chat.muted(host, eventId, attendeeId, { until: second.toISOString() });
        expect(changed).toMatchObject({ mutedAt: set.mutedAt, mutedUntil: second.toISOString() });
        expect(await storedMute(attendeeId)).toEqual({ hostMutedAt: before?.hostMutedAt, hostMutedUntil: second });
      });
      expect(auditRows).toBe(1);

      // The first host mute, and the change of its end.
      expect(await auditEntriesOf(attendeeId, 2)).toHaveLength(2);
    });

    it('sets a new start over a host mute that has ended', async () => {
      const { host, eventId, attendeeId } = await hostAndParticipant();
      await chat.muted(host, eventId, attendeeId);
      const ended = new Date(Date.now() - 60_000);
      await db.client.eventChatState.update({
        where: { attendeeId },
        data: { hostMutedAt: new Date(Date.now() - 3_600_000), hostMutedUntil: ended },
      });
      expect(await chat.mutesHolding(host, eventId)).toEqual([]);

      const muted = await chat.muted(host, eventId, attendeeId, { until: hoursFromNow(1) });

      const stored = await storedMute(attendeeId);
      expect(stored?.hostMutedAt?.getTime()).toBeGreaterThan(ended.getTime());
      expect(muted.mutedAt).toBe(stored?.hostMutedAt?.toISOString());
      expect((await chat.mutesHolding(host, eventId)).map((mute) => mute.attendeeId)).toEqual([attendeeId]);
    });

    it('works with the chat off, and in a cancelled and an archived event', async () => {
      const { host, eventId, attendeeId } = await hostAndParticipant();
      await chat.setPolicy(host, eventId, { chatEnabled: false }).expect(200);
      await chat.muted(host, eventId, attendeeId);
      await chat.unmuted(host, eventId, attendeeId);

      await chat.transition(host, eventId, 'cancel').expect(200);
      await chat.muted(host, eventId, attendeeId);
      expect((await chat.mutesHolding(host, eventId)).map((mute) => mute.attendeeId)).toEqual([attendeeId]);
      await chat.unmuted(host, eventId, attendeeId);

      const past = await createdEventId(host, {
        occurrences: [{ startDate: hoursFromNow(-30), endDate: hoursFromNow(-26) }],
      });
      const { attendeeId: pastAttendee } = await inviteAndAccept(baseUrl, host, await actors.user(), past);
      await chat.transition(host, past, 'archive').expect(200);
      await chat.muted(host, past, pastAttendee);
      await chat.unmuted(host, past, pastAttendee);
    });
  });

  describe('lifting one', () => {
    it('lets the attendee post again, and answers a sentence', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await chat.muted(host, eventId, attendeeId);
      expectErrorEnvelope(await chat.send(participant, eventId, 'Muted'), { status: 403, code: 'EVENT_CHAT_MUTED' });

      expect(await chat.unmuted(host, eventId, attendeeId)).toEqual(expect.any(String));

      await chat.sent(participant, eventId, 'Back');
      expect(await storedMute(attendeeId)).toMatchObject({ hostMutedAt: null, hostMutedUntil: null });
    });

    it('answers 200, writes nothing and records nothing for one that is not there, and for one that has ended', async () => {
      const { host, eventId, attendeeId } = await hostAndParticipant();
      const ended = { hostMutedAt: new Date(Date.now() - 3_600_000), hostMutedUntil: new Date(Date.now() - 60_000) };

      const { auditRows } = await auditRowsDuring(baseUrl, db.client, host, async () => {
        await chat.unmuted(host, eventId, attendeeId);
        expect(await storedMute(attendeeId)).toBeNull();

        await db.client.eventChatState.create({ data: { attendeeId, ...ended } });
        await chat.unmuted(host, eventId, attendeeId);
        expect(await storedMute(attendeeId)).toEqual(ended);
      });

      expect(auditRows).toBe(0);
      expect(await db.client.auditLog.count({ where: { event: { startsWith: 'event.chat.host_' } } })).toBe(0);
    });
  });

  describe('listing them', () => {
    it('lists the host mutes that hold, newest first, and leaves out an ended one and a removed attendee', async () => {
      const { host, eventId, attendeeId: first } = await hostAndParticipant();
      const second = await attendeeAs(host, eventId, SystemRole.EventParticipant);
      const third = await attendeeAs(host, eventId, SystemRole.EventParticipant);
      const fourth = await attendeeAs(host, eventId, SystemRole.EventParticipant);
      expect(await chat.mutesHolding(host, eventId)).toEqual([]);

      await chat.muted(host, eventId, first);
      await sleep(5);
      await chat.muted(host, eventId, second.attendeeId, { until: hoursFromNow(1) });
      await sleep(5);
      await chat.muted(host, eventId, third.attendeeId);
      await sleep(5);
      await chat.muted(host, eventId, fourth.attendeeId);

      // The second's host mute ends, and the third is removed.
      await db.client.eventChatState.update({
        where: { attendeeId: second.attendeeId },
        data: { hostMutedUntil: new Date(Date.now() - 1_000) },
      });
      await chat.removeAttendee(host, eventId, third.attendeeId).expect(200);

      const listed = await chat.mutesHolding(host, eventId);

      expect(listed.map((mute) => mute.attendeeId)).toEqual([fourth.attendeeId, first]);
      expect(listed[0]).toMatchObject({ mutedUntil: null, user: { id: fourth.actor.user.id } });
    });

    // Lifting a host mute from someone who moderates answers 409, so the list leaves such a
    // host mute out. The grant is read from the event role's permissions, so a role change
    // that gives or takes it is enough to move the host mute off the list and back.
    it('leaves out an attendee whose event role holds the delete-any grant, and lists them again once it goes', async () => {
      const { host, eventId, attendeeId } = await hostAndParticipant();
      const other = await attendeeAs(host, eventId, SystemRole.EventParticipant);

      await chat.muted(host, eventId, attendeeId);
      await chat.muted(host, eventId, other.attendeeId);
      expect((await chat.mutesHolding(host, eventId)).map((mute) => mute.attendeeId).sort()).toEqual(
        [attendeeId, other.attendeeId].sort(),
      );

      const roleNamed = async (name: SystemRole) => (await db.client.role.findUniqueOrThrow({ where: { name } })).id;
      const giveRole = (roleId: string) =>
        db.client.eventAttendeeRole.update({ where: { eventAttendeeId: attendeeId }, data: { roleId } });

      const participantRoleId = await roleNamed(SystemRole.EventParticipant);

      await giveRole(await roleNamed(SystemRole.EventModerator));

      expect((await chat.mutesHolding(host, eventId)).map((mute) => mute.attendeeId)).toEqual([other.attendeeId]);
      expectErrorEnvelope(await chat.unmute(host, eventId, attendeeId), {
        status: 409,
        code: 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE',
      });

      await giveRole(participantRoleId);

      expect((await chat.mutesHolding(host, eventId)).map((mute) => mute.attendeeId).sort()).toEqual(
        [attendeeId, other.attendeeId].sort(),
      );
      expect(await chat.unmuted(host, eventId, attendeeId)).toEqual(expect.any(String));
    });

    it('lists the host mutes of one event only', async () => {
      const mine = await hostAndParticipant();
      const other = await hostAndParticipant();
      await chat.muted(mine.host, mine.eventId, mine.attendeeId);
      await chat.muted(other.host, other.eventId, other.attendeeId);

      expect((await chat.mutesHolding(mine.host, mine.eventId)).map((mute) => mute.attendeeId)).toEqual([
        mine.attendeeId,
      ]);
    });
  });

  describe('what it does to the attendee', () => {
    it('refuses a send and an edit with EVENT_CHAT_MUTED and its end, and leaves reading and deleting their own', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const marker = freshMarker();
      const hostMessage = await chat.sent(host, eventId, marker);
      const own = await chat.sent(participant, eventId, 'Before the host mute');
      const until = new Date(Date.now() + 3_600_000).toISOString();

      await chat.muted(host, eventId, attendeeId, { until });

      for (const refused of [
        await chat.send(participant, eventId, 'Muted'),
        await chat.edit(participant, eventId, own.id, 'Muted'),
      ]) {
        expectErrorEnvelope(refused, { status: 403, code: 'EVENT_CHAT_MUTED' });
        expect(refused.body.mutedUntil).toBe(until);
      }

      // They still read, and delete what they wrote.
      const page = await chat.page(participant, eventId);
      expect(page.messages.map(({ id }) => id)).toEqual([own.id, hostMessage.id]);
      await chat.delete(participant, eventId, own.id).expect(200);

      // A host mute with no end carries a null end.
      await chat.muted(host, eventId, attendeeId);
      const open = await chat.send(participant, eventId, 'Muted');
      expectErrorEnvelope(open, { status: 403, code: 'EVENT_CHAT_MUTED' });
      expect(open.body.mutedUntil).toBeNull();

      await chat.unmuted(host, eventId, attendeeId);
      await chat.sent(participant, eventId, 'Back');
    });

    it('stops holding when its end passes, with no unmute', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const until = new Date(Date.now() + 2_500);

      await chat.muted(host, eventId, attendeeId, { until: until.toISOString() });
      expectErrorEnvelope(await chat.send(participant, eventId, 'Too soon'), { status: 403, code: 'EVENT_CHAT_MUTED' });

      await sleep(Math.max(0, until.getTime() - Date.now()) + 300);

      await chat.sent(participant, eventId, 'On time');
      expect(await chat.mutesHolding(host, eventId)).toEqual([]);
    });

    it('is lifted by the attendee’s removal, and is not there when they are added back', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await chat.muted(host, eventId, attendeeId);

      await chat.removeAttendee(host, eventId, attendeeId).expect(200);

      expect(await storedMute(attendeeId)).toMatchObject({ hostMutedAt: null, hostMutedUntil: null });
      expect(await chat.mutesHolding(host, eventId)).toEqual([]);
      expectErrorEnvelope(await chat.mute(host, eventId, attendeeId), {
        status: 404,
        code: 'EVENT_CHAT_ATTENDEE_NOT_FOUND',
      });

      await inviteAndAccept(baseUrl, host, participant, eventId);
      await chat.sent(participant, eventId, 'Back, with a clean slate');
    });
  });

  describe('the audit log', () => {
    it('records the host mute and its lifting once each, with ids and no text, and an ordinary message none', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const marker = freshMarker();
      const until = new Date(Date.now() + 3_600_000);
      const ids = { id: attendeeId, eventId, userId: participant.user.id };

      const { auditRows } = await auditRowsDuring(baseUrl, db.client, host, async () => {
        await chat.sent(host, eventId, marker);
        await chat.muted(host, eventId, attendeeId, { until: until.toISOString() });
        await chat.unmuted(host, eventId, attendeeId);
      });
      expect(auditRows).toBe(2);

      const entries = await auditEntriesOf(attendeeId, 2);
      expect(entries).toHaveLength(2);

      // The start the host mute was set at, as the log keeps it.
      const { hostMutedAt } = (entries[0].payload as { after: { hostMutedAt: string } }).after;
      expect(hostMutedAt).toEqual(expect.any(String));

      expect(entries[0]).toMatchObject({
        event: 'event.chat.host_muted',
        action: 'update',
        subject: ResourceType.EventAttendee,
        actorUserId: host.user.id,
        payload: {
          before: { ...ids, hostMutedAt: null, hostMutedUntil: null },
          after: { ...ids, hostMutedAt, hostMutedUntil: until.toISOString() },
        },
      });
      expect(entries[1]).toMatchObject({
        event: 'event.chat.host_unmuted',
        action: 'update',
        subject: ResourceType.EventAttendee,
        actorUserId: host.user.id,
        payload: {
          before: { ...ids, hostMutedAt, hostMutedUntil: until.toISOString() },
          after: { ...ids, hostMutedAt: null, hostMutedUntil: null },
        },
      });

      // Nothing of what anyone wrote is in the log, and the message left no entry.
      expect(JSON.stringify(await db.client.auditLog.findMany())).not.toContain(marker);
      expect(await db.client.auditLog.count({ where: { event: { startsWith: 'event.chat.message' } } })).toBe(0);
    });

    it('records a host mute that was refused, or did nothing, never', async () => {
      const { host, eventId, attendeeId } = await hostAndParticipant();
      const hostId = await hostAttendeeId(host, eventId);
      const eventModerator = await attendeeAs(host, eventId, SystemRole.EventModerator);

      const { auditRows } = await auditRowsDuring(baseUrl, db.client, host, async () => {
        await chat.mute(eventModerator.actor, eventId, hostId).expect(409);
        await chat.mute(host, eventId, hostId).expect(409);
        await chat.mute(host, eventId, attendeeId, { until: hoursFromNow(-1) }).expect(400);
        await chat.unmute(host, eventId, attendeeId).expect(200);
      });

      expect(auditRows).toBe(0);
      expect(await db.client.auditLog.count({ where: { event: { startsWith: 'event.chat.host_' } } })).toBe(0);
    });
  });

  // A write's order is what keeps two attendees who moderate the chat from
  // deadlocking, so the mechanism is pinned here as well as the answers (#1552).
  describe('when requests meet', () => {
    it('answers two attendees who moderate the chat giving each other a host mute both 409 without waiting on each other’s rows', async () => {
      const { host, eventId } = await hostAndParticipant();
      const coHost = await attendeeAs(host, eventId, SystemRole.EventCoHost);
      const hostId = await hostAttendeeId(host, eventId);

      // Both rows are locked as hard as a write can lock them. A request that
      // took either of them, even as a share, would wait for the holder, as one
      // that locked its own row before it knew the target moderates would.
      const answers = await withBarrier(async ({ holder }) => {
        await holder.begin();
        await expect(
          holder.query('SELECT id FROM event_attendees WHERE id = ANY($1) FOR UPDATE', [[hostId, coHost.attendeeId]]),
        ).resolves.toHaveLength(2);

        const requests = [
          fire(() => chat.mute(host, eventId, coHost.attendeeId)),
          fire(() => chat.mute(coHost.actor, eventId, hostId)),
        ];

        const outcome = await Promise.race([
          Promise.all(requests.map(({ settled }) => settled)),
          sleep(REQUEST_REACHES_LOCK_MS).then((): never => {
            throw new Error(
              'The requests are still waiting on the locked rows: they took a lock on the row of someone who moderates the chat',
            );
          }),
        ]);

        await holder.rollback();

        return outcome;
      });

      for (const answer of answers) {
        expectErrorEnvelope(answer, { status: 409, code: 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE' });
      }

      expect(await storedMute(hostId)).toBeNull();
      expect(await storedMute(coHost.attendeeId)).toBeNull();
    });

    it('answers two attendees who moderate the chat giving each other a host mute at once, with nothing held, both 409', async () => {
      const { host, eventId } = await hostAndParticipant();
      const coHost = await attendeeAs(host, eventId, SystemRole.EventCoHost);
      const hostId = await hostAttendeeId(host, eventId);

      for (let round = 0; round < 5; round += 1) {
        const answers = await Promise.all([
          chat.mute(host, eventId, coHost.attendeeId),
          chat.mute(coHost.actor, eventId, hostId),
        ]);

        for (const answer of answers) {
          expectErrorEnvelope(answer, { status: 409, code: 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE' });
        }
      }
    });

    // A send under way holds its author's row as a share. The host mute takes
    // that row for update, so it waits for the send to finish and the send's
    // answer is not lost to it (#1552).
    it('waits for a write of the attendee’s that holds their row, then sets the host mute', async () => {
      const { host, eventId, attendeeId } = await hostAndParticipant();
      const coHost = await attendeeAs(host, eventId, SystemRole.EventCoHost);

      // The second request is the same host mute, from a co-host.
      const { answers, waitedOn } = await queued({
        lock: { sql: 'SELECT id FROM event_attendees WHERE id = $1 FOR SHARE', params: [attendeeId] },
        first: () => chat.mute(host, eventId, attendeeId),
        second: () => chat.mute(coHost.actor, eventId, attendeeId),
      });

      const [first, second] = answers;
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body.mute).toEqual(first.body.mute);
      expect(await storedMute(attendeeId)).toMatchObject({ hostMutedAt: expect.any(Date), hostMutedUntil: null });

      // Both waited for the attendee's row, to take it for update.
      expect(waitedOn).toEqual([
        expect.stringMatching(/event_attendees.*FOR NO KEY UPDATE/s),
        expect.stringMatching(/event_attendees.*FOR NO KEY UPDATE/s),
      ]);

      // The second found the host mute the first set, and set nothing: one entry.
      const entries = await auditEntriesOf(attendeeId, 1);
      await sleep(500);
      expect(await auditEntriesOf(attendeeId, 1)).toHaveLength(1);
      expect(entries[0]).toMatchObject({ event: 'event.chat.host_muted', actorUserId: host.user.id });
    });
  });
});
