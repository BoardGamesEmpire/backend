import { InviteStatus, NotificationType, ResourceType, SystemRole } from '@bge/database';
import type { Actors, AuthenticatedActor, SessionActor } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import request from 'supertest';
import { unreadWhen } from '../notification/unread-poll';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { auditRowsDuring } from './event-audit';
import { queued } from './event-chat-queue';
import { createEventChatClient } from './event-chat-request';
import { arrangeListEntry } from './event-fixtures';
import type { AssignableAttendeeRole } from './event-join';
import { createEventInviteClient, inviteAndAccept } from './event-join';
import { attendeesPath, createEventClient } from './event-request';
import { attendeeEnvelope } from './event-wire';

const ROLE_CHANGED = 'event.attendee.role_changed';
const HOST_UNMUTED = 'event.chat.host_unmuted';

/**
 * Changing an attendee's event role in place, over the real routes and a real
 * database (#1171): who may give which role, what stays as it was, and what
 * follows the role (the invites they sent, a host mute, the audit log and the
 * notification). What the event chat's live topic says of it is in
 * `ws-live-event-chat.spec.ts` (#1547).
 */
describe("changing an attendee's event role (#1171)", () => {
  const baseUrl = requireBaseUrl(process.env);
  const chat = createEventChatClient(baseUrl);
  const { createdEventId } = createEventClient(baseUrl);
  const { invite, sentInvite } = createEventInviteClient(baseUrl);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const change = (by: AuthenticatedActor, eventId: string, attendeeId: string, role: string) =>
    request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${attendeeId}/role`)
      .set(by.headers)
      .send({ role });

  /** The name of the event role stored for the attendee, or `null` with no role row. */
  const storedRole = async (attendeeId: string): Promise<string | null> => {
    const row = await db.client.eventAttendeeRole.findUnique({
      where: { eventAttendeeId: attendeeId },
      select: { role: { select: { name: true } } },
    });

    return row?.role.name ?? null;
  };

  /** Someone who accepted an invite to the event, offering `role`. */
  const attendeeAs = async (
    host: AuthenticatedActor,
    eventId: string,
    role: AssignableAttendeeRole = SystemRole.EventParticipant,
  ) => {
    const actor = await actors.user();
    const { attendeeId } = await inviteAndAccept(baseUrl, host, actor, eventId, role);

    return { actor, attendeeId };
  };

  /** An event of a new host's, with one attendee in `role`. */
  const hostAndAttendee = async (role?: AssignableAttendeeRole) => {
    const host = await actors.user();
    const eventId = await createdEventId(host);

    return { host, eventId, ...(await attendeeAs(host, eventId, role)) };
  };

  const hostAttendeeId = async (host: AuthenticatedActor, eventId: string): Promise<string> =>
    (await db.client.eventAttendee.findFirstOrThrow({ where: { eventId, userId: host.user.id } })).id;

  const storedMute = (attendeeId: string) =>
    db.client.eventChatState.findUnique({
      where: { attendeeId },
      select: { hostMutedAt: true, hostMutedUntil: true },
    });

  const inviteStatus = async (id: string): Promise<InviteStatus> =>
    (await db.client.invite.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

  const auditRows = (attendeeId: string, event: string) =>
    db.client.auditLog.findMany({ where: { subjectId: attendeeId, event }, orderBy: { occurredAt: 'asc' } });

  /** The attendee's audit rows of `event`, once at least one has landed: the log is written after the response. */
  const auditRowsLanded = (attendeeId: string, event: string) =>
    pollUntil(
      async () => {
        const rows = await auditRows(attendeeId, event);

        return rows.length > 0 ? rows : undefined;
      },
      { description: () => `an audit row of ${event} for attendee ${attendeeId}` },
    );

  /** `actor`'s role-change notifications for the event, once they hold at least one. */
  const roleNotificationsOf = async (actor: SessionActor, eventId: string) => {
    const mine = (list: Awaited<ReturnType<typeof unreadWhen>>) =>
      list.filter(
        ({ payload, type }) => type === NotificationType.EventRoleChanged && payload?.['eventId'] === eventId,
      );

    return mine(await unreadWhen(baseUrl, actor, (list) => mine(list).length > 0));
  };

  describe('who may give which role', () => {
    it("refuses a participant their own row, and anyone else's", async () => {
      const { host, eventId, actor, attendeeId } = await hostAndAttendee();
      const other = await attendeeAs(host, eventId);

      // A participant holds an `update` on their own row, for their RSVP; it must not reach this route.
      await change(actor, eventId, attendeeId, SystemRole.EventCoHost).expect(403);
      await change(actor, eventId, other.attendeeId, SystemRole.EventSpectator).expect(403);

      expect(await storedRole(attendeeId)).toBe(SystemRole.EventParticipant);
      expect(await storedRole(other.attendeeId)).toBe(SystemRole.EventParticipant);
    });

    it('lets an organizer move an attendee only between the roles they may give out', async () => {
      const { host, eventId, attendeeId } = await hostAndAttendee();
      const organizer = await attendeeAs(host, eventId, SystemRole.EventOrganizer);
      const coHost = await attendeeAs(host, eventId, SystemRole.EventCoHost);
      const hostId = await hostAttendeeId(host, eventId);

      const answer = await change(organizer.actor, eventId, attendeeId, SystemRole.EventSpectator).expect(200);
      expect(attendeeEnvelope(answer, 'PATCH /api/events/:eventId/attendees/:attendeeId/role')).toMatchObject({
        id: attendeeId,
        role: { role: { name: SystemRole.EventSpectator } },
      });
      expect(await storedRole(attendeeId)).toBe(SystemRole.EventSpectator);

      await change(organizer.actor, eventId, attendeeId, SystemRole.EventCoHost).expect(403);
      await change(organizer.actor, eventId, coHost.attendeeId, SystemRole.EventParticipant).expect(403);
      await change(organizer.actor, eventId, hostId, SystemRole.EventParticipant).expect(403);

      expect(await storedRole(attendeeId)).toBe(SystemRole.EventSpectator);
      expect(await storedRole(coHost.attendeeId)).toBe(SystemRole.EventCoHost);
      expect(await storedRole(hostId)).toBe(SystemRole.EventHost);
    });

    it("refuses a co-host the host's row, with a code of its own", async () => {
      const { host, eventId, actor } = await hostAndAttendee(SystemRole.EventCoHost);
      const hostId = await hostAttendeeId(host, eventId);

      expectErrorEnvelope(await change(actor, eventId, hostId, SystemRole.EventParticipant), {
        status: 409,
        code: 'ATTENDEE_HOST_ROLE_FIXED',
      });
      expect(await storedRole(hostId)).toBe(SystemRole.EventHost);
    });

    it.each([SystemRole.EventHost, SystemRole.Owner])('refuses the host the role %s to give out', async (role) => {
      const { host, eventId, attendeeId } = await hostAndAttendee();

      await change(host, eventId, attendeeId, role).expect(400);
      expect(await storedRole(attendeeId)).toBe(SystemRole.EventParticipant);
    });

    it("lets an admin of the event's household change one, without attending", async () => {
      const [owner, admin] = [await actors.user(), await actors.user()];
      const { household } = await actors.householdWithMembers({
        owner,
        members: [{ actor: admin, role: SystemRole.HouseholdAdmin }],
      });
      const eventId = await createdEventId(owner, { householdId: household.id });
      const { attendeeId } = await attendeeAs(owner, eventId);

      await change(admin, eventId, attendeeId, SystemRole.EventCoHost).expect(200);
      expect(await storedRole(attendeeId)).toBe(SystemRole.EventCoHost);
    });
  });

  it('leaves the RSVP, its date, the notes and the offered games as they were', async () => {
    const { host, eventId, actor, attendeeId } = await hostAndAttendee();
    await request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${attendeeId}/status`)
      .set(actor.headers)
      .send({ status: 'Maybe', notes: 'Late by an hour' })
      .expect(200);
    await arrangeListEntry(db.client, eventId, actor.user.id);
    const stored = () =>
      db.client.eventAttendee.findUniqueOrThrow({
        where: { id: attendeeId },
        select: { status: true, rsvpDate: true, notes: true, createdAt: true, availableGames: true },
      });
    const before = await stored();
    expect(before).toMatchObject({ status: 'Maybe', notes: 'Late by an hour', rsvpDate: expect.any(Date) });
    expect(before.availableGames).toHaveLength(1);

    await change(host, eventId, attendeeId, SystemRole.EventCoHost).expect(200);

    expect(await stored()).toEqual(before);
  });

  it('takes the old role away by the next request, and tells nobody who stepped down themselves', async () => {
    const { host, eventId, actor, attendeeId } = await hostAndAttendee(SystemRole.EventCoHost);
    // The control: the co-host's grants are cached, and pass.
    await chat.setPolicy(actor, eventId, { chatEnabled: true }).expect(200);

    await change(actor, eventId, attendeeId, SystemRole.EventParticipant).expect(200);

    await chat.setPolicy(actor, eventId, { chatEnabled: true }).expect(403);

    // The host's later change is told, so a notification of the first would have arrived by then.
    await change(host, eventId, attendeeId, SystemRole.EventGuest).expect(200);
    const told = await roleNotificationsOf(actor, eventId);
    expect(told).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ role: SystemRole.EventGuest }) }),
    ]);
  });

  describe('the invites they sent (#1522)', () => {
    /** A co-host invite and a participant invite, both outstanding, from `sender`. */
    const bothInvites = async (sender: AuthenticatedActor, eventId: string) => {
      const [first, second] = [await actors.user(), await actors.user()];
      const coHost = await sentInvite(sender, eventId, { userId: first.user.id, role: SystemRole.EventCoHost });
      const participant = await sentInvite(sender, eventId, {
        userId: second.user.id,
        role: SystemRole.EventParticipant,
      });

      return { coHostInvite: coHost.id, participantInvite: participant.id };
    };

    it('are revoked where they could no longer send them', async () => {
      const { host, eventId, actor, attendeeId } = await hostAndAttendee(SystemRole.EventCoHost);
      const { coHostInvite, participantInvite } = await bothInvites(actor, eventId);

      await change(host, eventId, attendeeId, SystemRole.EventParticipant).expect(200);

      expect(await inviteStatus(coHostInvite)).toBe(InviteStatus.Revoked);
      expect(await inviteStatus(participantInvite)).toBe(InviteStatus.Pending);
    });

    it('stay where a household role still lets them send', async () => {
      const [owner, admin] = [await actors.user(), await actors.user()];
      const { household } = await actors.householdWithMembers({
        owner,
        members: [{ actor: admin, role: SystemRole.HouseholdAdmin }],
      });
      const eventId = await createdEventId(owner, { householdId: household.id });
      const { attendeeId } = await inviteAndAccept(baseUrl, owner, admin, eventId, SystemRole.EventCoHost);
      const { coHostInvite, participantInvite } = await bothInvites(admin, eventId);

      await change(owner, eventId, attendeeId, SystemRole.EventParticipant).expect(200);

      expect(await inviteStatus(coHostInvite)).toBe(InviteStatus.Pending);
      expect(await inviteStatus(participantInvite)).toBe(InviteStatus.Pending);
    });
  });

  describe('a host mute, once they moderate the chat', () => {
    it('ends, and the audit log records that and the role change once each', async () => {
      const { host, eventId, actor, attendeeId } = await hostAndAttendee();
      await chat.muted(host, eventId, attendeeId);

      await change(host, eventId, attendeeId, SystemRole.EventModerator).expect(200);

      expect(await storedMute(attendeeId)).toEqual({ hostMutedAt: null, hostMutedUntil: null });
      expect(await auditRowsLanded(attendeeId, HOST_UNMUTED)).toHaveLength(1);

      const ids = { id: attendeeId, eventId, userId: actor.user.id };
      expect(await auditRowsLanded(attendeeId, ROLE_CHANGED)).toEqual([
        expect.objectContaining({
          action: 'update',
          subject: ResourceType.EventAttendee,
          actorUserId: host.user.id,
          payload: {
            before: { ...ids, role: SystemRole.EventParticipant },
            after: { ...ids, role: SystemRole.EventModerator },
          },
        }),
      ]);
    });

    it('is cleared but not announced when it had already ended', async () => {
      const { host, eventId, attendeeId } = await hostAndAttendee();
      await chat.muted(host, eventId, attendeeId);
      await db.client.eventChatState.update({
        where: { attendeeId },
        data: { hostMutedAt: new Date(Date.now() - 7_200_000), hostMutedUntil: new Date(Date.now() - 3_600_000) },
      });

      // The role change is the one row: nothing says a mute was lifted.
      const { auditRows: rows } = await auditRowsDuring(baseUrl, db.client, host, async () => {
        await change(host, eventId, attendeeId, SystemRole.EventModerator).expect(200);
      });

      expect(rows).toBe(1);
      expect(await storedMute(attendeeId)).toEqual({ hostMutedAt: null, hostMutedUntil: null });
      expect(await auditRows(attendeeId, HOST_UNMUTED)).toEqual([]);
    });
  });

  it('changes nothing, and records and tells nothing, for the role they already hold', async () => {
    const { host, eventId, actor, attendeeId } = await hostAndAttendee(SystemRole.EventCoHost);
    const invitee = await actors.user();
    const invite = await sentInvite(actor, eventId, { userId: invitee.user.id, role: SystemRole.EventCoHost });

    const { auditRows: rows } = await auditRowsDuring(baseUrl, db.client, host, async () => {
      await change(host, eventId, attendeeId, SystemRole.EventCoHost).expect(200);
    });

    expect(rows).toBe(0);
    expect(await inviteStatus(invite.id)).toBe(InviteStatus.Pending);

    // The next change is told, so a notification of the first would have arrived by then.
    await change(host, eventId, attendeeId, SystemRole.EventGuest).expect(200);
    expect(await roleNotificationsOf(actor, eventId)).toHaveLength(1);
  });

  it('tells the attendee who changed it, and to what', async () => {
    const { host, eventId, actor, attendeeId } = await hostAndAttendee();
    const { profile, username } = await db.client.user.findUniqueOrThrow({
      where: { id: host.user.id },
      select: { username: true, profile: { select: { displayName: true } } },
    });

    await change(host, eventId, attendeeId, SystemRole.EventOrganizer).expect(200);

    expect(await roleNotificationsOf(actor, eventId)).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          role: SystemRole.EventOrganizer,
          changedByName: profile?.displayName ?? username,
        }),
      }),
    ]);
  });

  describe('meeting another request at the attendee', () => {
    const attendeeRow = (attendeeId: string) => ({
      sql: 'SELECT id FROM event_attendees WHERE id = $1 FOR UPDATE',
      params: [attendeeId],
    });

    it('answers 404 after a removal, and gives the removed attendee no role', async () => {
      const { host, eventId, attendeeId } = await hostAndAttendee();

      const { answers } = await queued({
        lock: attendeeRow(attendeeId),
        first: () => chat.removeAttendee(host, eventId, attendeeId),
        second: () => change(host, eventId, attendeeId, SystemRole.EventCoHost),
      });

      expect(answers.map(({ status }) => status)).toEqual([200, 404]);
      expect(await storedRole(attendeeId)).toBeNull();
    });

    it('ends a host mute set just before it', async () => {
      const { host, eventId, attendeeId } = await hostAndAttendee();

      const { answers } = await queued({
        lock: attendeeRow(attendeeId),
        first: () => chat.mute(host, eventId, attendeeId),
        second: () => change(host, eventId, attendeeId, SystemRole.EventModerator),
      });

      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      expect(await storedMute(attendeeId)).toEqual({ hostMutedAt: null, hostMutedUntil: null });
    });

    it("refuses a co-host's own request for the role just taken from them", async () => {
      const { host, eventId, actor, attendeeId } = await hostAndAttendee(SystemRole.EventCoHost);

      // Theirs is past the route's check, as a co-host, before the host's change commits.
      const { answers } = await queued({
        lock: attendeeRow(attendeeId),
        first: () => change(host, eventId, attendeeId, SystemRole.EventParticipant),
        second: () => change(actor, eventId, attendeeId, SystemRole.EventCoHost),
      });

      expect(answers.map(({ status }) => status)).toEqual([200, 403]);
      expect(await storedRole(attendeeId)).toBe(SystemRole.EventParticipant);
    });

    describe('an invite they send that only their old role could (#1522)', () => {
      const coHostInvitesBy = (inviterId: string, eventId: string) =>
        db.client.invite.findMany({ where: { eventId, inviterId }, select: { status: true } });

      it('is refused when it comes second', async () => {
        const { host, eventId, actor, attendeeId } = await hostAndAttendee(SystemRole.EventCoHost);
        const invitee = await actors.user();

        const { answers } = await queued({
          lock: attendeeRow(attendeeId),
          first: () => change(host, eventId, attendeeId, SystemRole.EventParticipant),
          second: () => invite(actor, eventId, { userId: invitee.user.id, role: SystemRole.EventCoHost }),
        });

        expect(answers.map(({ status }) => status)).toEqual([200, 403]);
        expect(await coHostInvitesBy(actor.user.id, eventId)).toEqual([]);
      });

      it('is revoked when it comes first', async () => {
        const { host, eventId, actor, attendeeId } = await hostAndAttendee(SystemRole.EventCoHost);
        const invitee = await actors.user();

        const { answers } = await queued({
          lock: attendeeRow(attendeeId),
          first: () => invite(actor, eventId, { userId: invitee.user.id, role: SystemRole.EventCoHost }),
          second: () => change(host, eventId, attendeeId, SystemRole.EventParticipant),
        });

        expect(answers.map(({ status }) => status)).toEqual([201, 200]);
        expect(await coHostInvitesBy(actor.user.id, eventId)).toEqual([{ status: InviteStatus.Revoked }]);
      });
    });
  });
});
