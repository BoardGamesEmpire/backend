import {
  AvailabilityResponse,
  EventParticipationStatus,
  EventSchedulingMode,
  EventStatus,
  OccurrenceOverrideScope,
  OccurrenceStatus,
  SystemRole,
} from '@bge/database';
import type { Actors, AuthenticatedActor, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { expectLockWaiter, withBarrier } from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { auditRowsDuring } from './event-audit';
import { fire, REQUEST_REACHES_LOCK_MS } from './event-chat-queue';
import { arrangeListEntry, hoursFromNow } from './event-fixtures';
import { createEventInviteClient, inviteAndAccept } from './event-join';
import { attendeesPath, createEventClient, eventPolicyPath, EVENTS_PATH, occurrencePolicyPath } from './event-request';
import { eventEnvelope, eventGameEnvelope, occurrenceEnvelope } from './event-wire';
import type { ArrangedWrites, EventWrite } from './event-write-cases';
import { createEventWriteCases } from './event-write-cases';

/** What a refused write answers. */
interface Refusal {
  readonly code: string;
  readonly status: number;
}

/** What a write answers in one state of its event. */
type Outcome = Refusal | 'works';

/** The states an event is stamped with. */
type EventState = 'archived' | 'cancelled' | 'cancelled and archived';

const CANCELLED: Refusal = { code: 'EVENT_CANCELLED', status: 400 };
const ARCHIVED: Refusal = { code: 'EVENT_ARCHIVED', status: 400 };

/** Planning the event: refused in both states. */
const PLANNING = { archived: ARCHIVED, cancelled: CANCELLED } as const;

/** Host upkeep: a cancelled event takes it, since its host may be putting it right before reopening it. */
const UPKEEP = { archived: ARCHIVED, cancelled: 'works' } as const;

/**
 * Taking back what someone brought, settling an invite, removing an attendee
 * and deleting the event: neither state holds anyone to the event.
 */
const LEAVING = { archived: 'works', cancelled: 'works' } as const;

/**
 * What each write shared with the delete matrix answers. A write added there
 * without an entry here fails this spec as it loads, so it can't go out
 * without a decision on whether these states refuse it.
 */
const SHARED_OUTCOMES: Readonly<Record<string, { readonly archived: Outcome; readonly cancelled: Outcome }>> = {
  'POST /occurrences (add a date)': PLANNING,
  'PATCH /occurrences/:id (edit a date)': PLANNING,
  'DELETE /occurrences/:id (remove a date)': PLANNING,
  'POST /occurrences/:id/confirm': PLANNING,
  'POST /occurrences/:id/decline': PLANNING,
  'POST /occurrences/:id/cancel': PLANNING,
  'POST /occurrences/:id/availability': PLANNING,
  'POST /nominations (nominate)': PLANNING,
  'POST /nominations/direct-add': PLANNING,
  'PATCH /nominations/:id/withdraw': LEAVING,
  'POST /nominations/:id/votes': PLANNING,
  'POST /nominations/:id/resolve': PLANNING,
  'POST /nominations/:id/approve': PLANNING,
  'POST /nominations/:id/reject': PLANNING,
  'POST /attendees (add an attendee)': PLANNING,
  'DELETE /attendees/:id (remove an attendee)': LEAVING,
  'PATCH /attendees/:id/status (RSVP)': PLANNING,
  'POST /attendees/:id/games (offer a game)': PLANNING,
  'POST /attendees/:id/games/batch (offer several games)': PLANNING,
  'DELETE /attendees/:id/games/:gameListId (take a game back)': LEAVING,
};

/** The shared arrangement, and what the writes only this spec sends name. */
interface ArrangedInState extends ArrangedWrites {
  readonly checkInId: string;
  readonly invitee: SessionActor;
  readonly inviteId: string;
  readonly lineupGameId: string;
  readonly liveId: string;
  readonly newcomer: SessionActor;
  readonly participant: SessionActor;
  readonly participantAttendeeId: string;

  /** An invite the participant sent, since a host withdraws their own rather than revoking it. */
  readonly participantInviteId: string;
}

/**
 * Every write beneath an event, on a cancelled one, an archived one, and one
 * that is both (#956): which are refused, with which code, and that a refused
 * one writes nothing.
 *
 * The state is stamped straight on the event's row, which leaves its dates and
 * nominations in play. A cancel through the API calls the dates off too, so a
 * write to one of them would be refused for the date's sake, and this would
 * pass with no check on the event at all. Stamped, only that check can refuse
 * the write. What wins once the dates are called off as well is the real
 * routes' tests, below the matrix.
 */
describe('writes on a cancelled or archived event (#956)', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const shared = createEventWriteCases({ actors: () => actors, baseUrl, db: () => db });
  const { createdEventId } = createEventClient(baseUrl);
  const { accept, decline, invite, revoke, sentInvite, withdraw } = createEventInviteClient(baseUrl);

  const post = (actor: AuthenticatedActor, path: string, body: Record<string, unknown> = {}) =>
    request(baseUrl).post(`${EVENTS_PATH}/${path}`).set(actor.headers).send(body);

  const patch = (actor: AuthenticatedActor, path: string, body: Record<string, unknown>) =>
    request(baseUrl).patch(`${EVENTS_PATH}/${path}`).set(actor.headers).send(body);

  const arrange = async (): Promise<ArrangedInState> => {
    const [participant, invitee, newcomer, friend] = await Promise.all([
      actors.user(),
      actors.user(),
      actors.user(),
      actors.user(),
    ]);
    const arranged = await shared.arrange({ inHousehold: false });
    const { eventId, host, hostAttendeeId } = arranged;
    const { attendeeId: participantAttendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);
    const lineupGame = eventGameEnvelope(
      await post(
        host,
        `${eventId}/nominations/direct-add`,
        await arrangeListEntry(db.client, eventId, host.user.id),
      ).expect(201),
      'POST /api/events/:eventId/nominations/direct-add as the host',
    );
    // A date under way with the host checked in, written as rows: an archive
    // through the API refuses an event with a live date.
    const live = await db.client.eventOccurrence.create({
      data: {
        eventId,
        status: OccurrenceStatus.Confirmed,
        startDate: hoursFromNow(-1),
        endDate: hoursFromNow(3),
        openedAt: new Date(),
      },
      select: { id: true },
    });
    const checkIn = await db.client.eventCheckIn.create({
      data: { occurrenceId: live.id, attendeeId: hostAttendeeId, checkedInById: host.user.id },
      select: { id: true },
    });

    return {
      ...arranged,
      checkInId: checkIn.id,
      invitee,
      inviteId: (await sentInvite(host, eventId, { userId: invitee.user.id })).id,
      lineupGameId: lineupGame.id,
      liveId: live.id,
      newcomer,
      participant,
      participantAttendeeId,
      participantInviteId: (await sentInvite(participant, eventId, { userId: friend.user.id })).id,
    };
  };

  const stamp = (eventId: string, state: EventState) => {
    const at = new Date();

    return db.client.event.update({
      where: { id: eventId },
      data: {
        archivedAt: state === 'cancelled' ? null : at,
        cancelledAt: state === 'archived' ? null : at,
      },
    });
  };

  /** The rows a write could change: those the delete matrix reads, the event's invites, and both kinds of policy. */
  const rowsOf = async (eventId: string) => {
    const policyLists = {
      allowedCategories: { select: { categoryId: true }, orderBy: { categoryId: 'asc' } },
      allowedPlatforms: { select: { platformId: true }, orderBy: { platformId: 'asc' } },
      allowedPlatformTypes: { select: { platformType: true }, orderBy: { platformType: 'asc' } },
    } as const;
    const [beneath, invites, policy, datePolicies] = await Promise.all([
      shared.rowsBeneath(eventId),
      db.client.invite.findMany({ where: { eventId }, orderBy: { id: 'asc' } }),
      db.client.eventPolicy.findUniqueOrThrow({ where: { eventId }, include: policyLists }),
      db.client.eventOccurrencePolicy.findMany({
        where: { occurrence: { is: { eventId } } },
        include: policyLists,
        orderBy: { id: 'asc' },
      }),
    ]);

    return { ...beneath, datePolicies, invites, policy };
  };

  interface StateWrite extends EventWrite<ArrangedInState> {
    readonly archived: Outcome;
    readonly cancelled: Outcome;

    /** Who sends it, the host unless it says otherwise. */
    readonly sender?: (arranged: ArrangedInState) => SessionActor;
  }

  const sharedWrites = shared.writes.map((write): StateWrite => {
    const outcomes = SHARED_OUTCOMES[write.route];

    if (!outcomes) {
      throw new Error(`Say what ${write.route} answers on a cancelled and on an archived event, in SHARED_OUTCOMES`);
    }

    return { ...write, ...outcomes };
  });

  /** The writes only this spec sends. */
  const ownWrites: readonly StateWrite[] = [
    {
      route: 'PATCH /events/:id (edit the event)',
      ...UPKEEP,
      send: ({ eventId, host }) => patch(host, eventId, { title: 'Too late' }),
    },
    {
      route: 'PATCH /events/:id/policy',
      ...UPKEEP,
      send: ({ eventId, host }) =>
        request(baseUrl).patch(eventPolicyPath(eventId)).set(host.headers).send({ maxAttendees: 7 }),
    },
    {
      route: 'PATCH /occurrences/:id/policy',
      ...UPKEEP,
      send: ({ eventId, host, proposedId }) =>
        request(baseUrl).patch(occurrencePolicyPath(eventId, proposedId)).set(host.headers).send({ maxAttendees: 7 }),
    },
    {
      route: 'PATCH /attendees/:id/role',
      ...UPKEEP,
      send: ({ eventId, host, participantAttendeeId }) =>
        request(baseUrl)
          .patch(`${attendeesPath(eventId)}/${participantAttendeeId}/role`)
          .set(host.headers)
          .send({ role: SystemRole.EventSpectator }),
    },
    {
      route: 'POST /invites (invite someone)',
      ...PLANNING,
      send: ({ eventId, host, newcomer }) => invite(host, eventId, { userId: newcomer.user.id }),
    },
    {
      route: 'POST /api/invites/:id/accept',
      ...PLANNING,
      send: ({ invitee, inviteId }) => accept(invitee, inviteId),
      sender: ({ invitee }) => invitee,
    },
    {
      route: 'POST /api/invites/:id/decline',
      ...LEAVING,
      send: ({ invitee, inviteId }) => decline(invitee, inviteId),
    },
    {
      route: 'POST /api/invites/:id/withdraw',
      ...LEAVING,
      send: ({ host, inviteId }) => withdraw(host, inviteId),
    },
    {
      route: 'POST /invites/:id/revoke',
      ...LEAVING,
      send: ({ eventId, host, participantInviteId }) => revoke(host, eventId, participantInviteId),
    },
    {
      route: 'DELETE /occurrences/:id/check-ins/:id (undo a check-in)',
      ...LEAVING,
      send: ({ checkInId, eventId, host, liveId }) =>
        request(baseUrl)
          .delete(`${EVENTS_PATH}/${eventId}/occurrences/${liveId}/check-ins/${checkInId}`)
          .set(host.headers),
    },
    {
      route: 'DELETE /events/:id (delete the event)',
      ...LEAVING,
      send: ({ eventId, host }) => request(baseUrl).delete(`${EVENTS_PATH}/${eventId}`).set(host.headers),
    },
    {
      // A cancelled event's lineup is the record of what was planned (#769).
      route: 'DELETE /lineup/:id (take a game out)',
      archived: ARCHIVED,
      cancelled: { code: 'LINEUP_STARTED', status: 409 },
      send: ({ eventId, host, lineupGameId }) =>
        request(baseUrl).delete(`${EVENTS_PATH}/${eventId}/lineup/${lineupGameId}`).set(host.headers),
    },
  ];

  const cases = (['cancelled', 'archived', 'cancelled and archived'] as const).flatMap((state) =>
    [...sharedWrites, ...ownWrites].map((write) => ({
      ...write,
      // An event that is both answers for the archive, which has to go first.
      outcome: state === 'cancelled' ? write.cancelled : write.archived,
      state,
    })),
  );

  const refused = cases.flatMap(({ outcome, ...write }) => (outcome === 'works' ? [] : [{ ...write, ...outcome }]));
  const working = cases.filter(({ outcome }) => outcome === 'works');

  it.each(refused)(
    '$route answers $status $code on an event that is $state, and writes nothing',
    async ({ code, send, sender = ({ host }) => host, state, status }) => {
      const arranged = await arrange();
      await stamp(arranged.eventId, state);
      const before = await rowsOf(arranged.eventId);

      const { auditRows, result } = await auditRowsDuring(baseUrl, db.client, sender(arranged), async () =>
        send(arranged),
      );

      expect({ code: result.body.code, status: result.status }).toEqual({ code, status });
      expect(await rowsOf(arranged.eventId)).toEqual(before);
      expect(auditRows).toBe(0);
    },
  );

  it.each(working)('$route still goes through on an event that is $state', async ({ send, state }) => {
    const arranged = await arrange();
    await stamp(arranged.eventId, state);

    const response = await send(arranged);

    expect([200, 201]).toContain(response.status);
  });

  // Through the API's own cancel and archive, which leave the dates called off
  // or passed. Each write below would be refused for its date's sake as well,
  // and the answer names the event, which is what the host has to change.
  describe('through the real cancel and archive', () => {
    const dateWrites = (host: AuthenticatedActor, eventId: string, occurrenceId: string) => {
      const date = `${eventId}/occurrences/${occurrenceId}`;

      return {
        cancel: () => post(host, `${date}/cancel`),
        confirm: () => post(host, `${date}/confirm`),
        decline: () => post(host, `${date}/decline`),
        vote: () => post(host, `${date}/availability`, { response: AvailabilityResponse.Available }),
      };
    };

    it('a cancelled event answers EVENT_CANCELLED for each of its dates, whatever the cancel made of them', async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host, {
        schedulingMode: EventSchedulingMode.Poll,
        occurrences: [{ startDate: hoursFromNow(24) }, { startDate: hoursFromNow(48) }],
      });
      const [first, second] = await db.client.eventOccurrence.findMany({
        where: { eventId },
        orderBy: { sortOrder: 'asc' },
      });
      await post(host, `${eventId}/occurrences/${first.id}/confirm`).expect(201);
      await expect(
        db.client.eventOccurrence.findMany({
          where: { eventId },
          orderBy: { sortOrder: 'asc' },
          select: { status: true },
        }),
      ).resolves.toEqual([{ status: OccurrenceStatus.Confirmed }, { status: OccurrenceStatus.Proposed }]);

      await post(host, `${eventId}/cancel`).expect(200);

      for (const { id } of [first, second]) {
        for (const [write, send] of Object.entries(dateWrites(host, eventId, id))) {
          const { body, status } = await send();

          expect({ code: body.code, status, write }).toEqual({ ...CANCELLED, write });
        }
      }
    });

    // The event's policy is judged against what each date sets, called-off
    // dates included, and the refusal tells the host to change those first.
    it("a cancelled event lets its host clear a date's policy that holds up a change to the event's", async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host, { occurrences: [{ startDate: hoursFromNow(24) }] });
      const { id: dateId } = await db.client.eventOccurrence.findFirstOrThrow({ where: { eventId } });
      const datePolicy = (body: Record<string, unknown>) =>
        request(baseUrl).patch(occurrencePolicyPath(eventId, dateId)).set(host.headers).send(body);
      const allowNoOverrides = () =>
        request(baseUrl)
          .patch(eventPolicyPath(eventId))
          .set(host.headers)
          .send({ occurrenceOverrideScope: OccurrenceOverrideScope.None });
      await datePolicy({ maxAttendees: 4 }).expect(200);
      await post(host, `${eventId}/cancel`).expect(200);

      const heldUp = await allowNoOverrides().expect(400);
      expect(heldUp.body).toMatchObject({
        code: 'EVENT_POLICY_OCCURRENCES_EXCEED_SCOPE',
        occurrenceIds: [dateId],
      });

      await datePolicy({ maxAttendees: null }).expect(200);
      await allowNoOverrides().expect(200);
    });

    it('an archived event answers EVENT_ARCHIVED for a date that has passed or ended', async () => {
      const host = await actors.user();
      // Several days, so the event takes a second date beside its first.
      const eventId = await createdEventId(host, {
        schedulingMode: EventSchedulingMode.MultiDay,
        occurrences: [{ startDate: hoursFromNow(-30), endDate: hoursFromNow(-26) }],
      });
      const ended = await db.client.eventOccurrence.findFirstOrThrow({ where: { eventId } });
      const passed = occurrenceEnvelope(
        await post(host, `${eventId}/occurrences`, {
          startDate: hoursFromNow(-30),
          endDate: hoursFromNow(-28),
          status: OccurrenceStatus.Proposed,
        }).expect(201),
        'POST /api/events/:eventId/occurrences as the host',
      );
      expect([ended.status, passed.status]).toEqual([OccurrenceStatus.Confirmed, OccurrenceStatus.Proposed]);

      const archived = eventEnvelope(await post(host, `${eventId}/archive`).expect(200), 'POST archive');
      expect(archived.status).toBe(EventStatus.Archived);

      const { confirm, vote } = dateWrites(host, eventId, passed.id);

      expect((await confirm().expect(400)).body.code).toBe('EVENT_ARCHIVED');
      expect((await vote().expect(400)).body.code).toBe('EVENT_ARCHIVED');
      // OCCURRENCE_ENDED would tell the host to reopen the date, which the
      // archive refuses.
      const moved = await patch(host, `${eventId}/occurrences/${ended.id}`, { endDate: hoursFromNow(-25) }).expect(400);
      expect(moved.body.code).toBe('EVENT_ARCHIVED');
    });
  });

  // The state is judged after the grant, so a caller who may not make the
  // write learns nothing of the event from the refusal.
  it('answers 403, not the state, to a participant without the grant', async () => {
    const arranged = await arrange();
    const { eventId, hostAttendeeId, openNominationId, participant, proposedId } = arranged;
    await stamp(eventId, 'archived');
    const before = await rowsOf(eventId);

    await patch(participant, eventId, { title: 'Not mine to edit' }).expect(403);
    await patch(participant, `${eventId}/occurrences/${proposedId}`, { label: 'Not mine to edit' }).expect(403);
    await post(participant, `${eventId}/nominations/${openNominationId}/resolve`).expect(403);
    await patch(participant, `${eventId}/attendees/${hostAttendeeId}/status`, {
      status: EventParticipationStatus.NotAttending,
    }).expect(403);

    expect(await rowsOf(eventId)).toEqual(before);
  });

  /**
   * An RSVP queued behind a cancel. The barrier is the cancel: it stamps the
   * event's row and holds it uncommitted, so the RSVP reads the event as on
   * until it queues on the row. Once the cancel commits, it reads the event
   * under its lock, and answers as one sent after the cancel would.
   */
  it('refuses an RSVP queued behind a cancel, and leaves the RSVP as it was', async () => {
    const host = await actors.user();
    const eventId = await createdEventId(host);
    const hostAttendee = () =>
      db.client.eventAttendee.findFirstOrThrow({
        where: { eventId, userId: host.user.id },
        select: { id: true, rsvpDate: true, status: true },
      });
    const attendee = await hostAttendee();

    const { auditRows, result } = await auditRowsDuring(baseUrl, db.client, host, () =>
      withBarrier(async (barrier) => {
        const { holder, observer, waiter } = barrier;

        await holder.begin();
        await expect(
          holder.query('UPDATE events SET cancelled_at = now() WHERE id = $1 RETURNING id', [eventId]),
        ).resolves.toHaveLength(1);

        // Deliberately not awaited: it is supposed to be stuck.
        const rsvp = fire(() =>
          patch(host, `${eventId}/attendees/${attendee.id}/status`, { status: EventParticipationStatus.NotAttending }),
        );

        const waiting = await expectLockWaiter(barrier, {
          heldBy: holder.pid,
          description: 'the RSVP',
          timeoutMs: REQUEST_REACHES_LOCK_MS,
          exclude: [waiter.pid, observer.pid],
          settledEarly: rsvp.settledEarly,
        });

        await holder.commit();

        return { queuedOn: waiting.query, response: await rsvp.settled };
      }),
    );

    expect(result.response.status).toBe(400);
    expect(result.response.body.code).toBe('EVENT_CANCELLED');
    await expect(hostAttendee()).resolves.toEqual(attendee);
    expect(auditRows).toBe(0);
    // Last, so a run against a lib that doesn't lock fails on the outcome
    // above rather than here.
    expect(result.queuedOn).toMatch(/FROM events WHERE id = \$1 FOR SHARE/);
  });
});
