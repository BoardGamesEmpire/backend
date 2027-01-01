import {
  AvailabilityResponse,
  EventParticipationStatus,
  EventSchedulingMode,
  GameAdditionMode,
  NominationStatus,
  OccurrenceStatus,
  Reach,
  VoteType,
} from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { arrangeCollectionEntry } from '../game-collection/game-collection-fixtures';
import type { TestDatabase } from '../support/test-db';
import { arrangeListEntry, hoursFromNow } from './event-fixtures';
import { attendeeGamesPath, attendeesPath, createEventClient, EVENTS_PATH, offerGamesPath } from './event-request';
import { attendeeEnvelope } from './event-wire';

/** A game the host offers, as a direct add's body names it. */
type OfferedEntry = Awaited<ReturnType<typeof arrangeListEntry>>;

/** An event where every write of {@link createEventWriteCases} goes through, and the rows they name. */
export interface ArrangedWrites {
  readonly awaitingNominationId: string;
  readonly confirmedId: string;
  readonly eventId: string;
  readonly guestAttendeeId: string;
  readonly host: SessionActor;
  readonly hostAttendeeId: string;
  readonly householdId: string | undefined;
  readonly openNominationId: string;
  readonly proposedId: string;
  readonly toDirectAdd: OfferedEntry;
  readonly toNominate: OfferedEntry;
  readonly toOffer: string;
  readonly toTakeBack: OfferedEntry;
}

/** One write beneath an event, and how it is sent to an arranged one. */
export interface EventWrite<TArranged extends ArrangedWrites = ArrangedWrites> {
  readonly route: string;
  readonly send: (arranged: TArranged) => request.Test;
}

/** What the cases need from a spec, read when a case runs: a spec makes both in its `beforeAll`. */
export interface EventWriteCasesSource {
  readonly actors: () => Actors;
  readonly baseUrl: string;
  readonly db: () => TestDatabase;
}

/**
 * Every write beneath an event, the event they all go through on, and a read
 * of every row they could change. Shared by the specs that show an event in
 * some state refusing them: a deleted one (#1065), and a cancelled or an
 * archived one (#956). A new write beneath an event is added here, so each of
 * those specs covers it.
 */
export function createEventWriteCases({ actors, baseUrl, db }: EventWriteCasesSource) {
  const { createdEventId } = createEventClient(baseUrl);

  const eventPath = (eventId: string) => `${EVENTS_PATH}/${eventId}`;

  /** A guest attendee's body: a name and an address, both required without an account. */
  const guest = (guestName: string) => ({
    guestName,
    guestEmail: `e2e-guest-${randomUUID().slice(0, 8)}@example.com`,
  });
  const occurrencePath = (eventId: string, occurrenceId: string) => `${eventPath(eventId)}/occurrences/${occurrenceId}`;
  const nominationPath = (eventId: string, nominationId: string) => `${eventPath(eventId)}/nominations/${nominationId}`;

  /** Everything beneath the event, each table in a stable order, to compare whole. */
  const rowsBeneath = async (eventId: string) => {
    const byId = { orderBy: { id: 'asc' } } as const;
    const [event, occurrences, attendees, roles, nominations, votes, availability, offered, lineup] = await Promise.all(
      [
        db().client.event.findUniqueOrThrow({ where: { id: eventId } }),
        db().client.eventOccurrence.findMany({ where: { eventId }, ...byId }),
        db().client.eventAttendee.findMany({ where: { eventId }, ...byId }),
        db().client.eventAttendeeRole.findMany({ where: { eventAttendee: { is: { eventId } } }, ...byId }),
        db().client.eventGameNomination.findMany({ where: { eventId }, ...byId }),
        db().client.eventGameVote.findMany({ where: { nomination: { is: { eventId } } }, ...byId }),
        db().client.eventAvailabilityVote.findMany({ where: { occurrence: { is: { eventId } } }, ...byId }),
        db().client.eventAttendeeGameList.findMany({ where: { attendee: { is: { eventId } } }, ...byId }),
        db().client.eventGame.findMany({
          where: { OR: [{ eventId }, { occurrence: { is: { eventId } } }] },
          ...byId,
        }),
      ],
    );

    return { event, occurrences, attendees, roles, nominations, votes, availability, offered, lineup };
  };

  /**
   * An event the host attends, in a household the host owns alone when
   * `inHousehold`, where every write below would go through:
   *
   * - a Proposed and a Confirmed date;
   * - a guest attendee;
   * - an Open and an AwaitingApproval nomination by the host;
   * - games the host offers, one each for a nomination, a direct add and a
   *   take-back, and a collection entry not yet offered.
   *
   * It takes several dates, so adding one is open, and the policy adds games
   * directly, so both a nomination and a direct add are open. The nominations
   * are written as rows in the states the settles need.
   */
  const arrange = async ({ inHousehold }: { inHousehold: boolean }): Promise<ArrangedWrites> => {
    const host = await actors().user();
    const householdId = inHousehold
      ? (await actors().householdWithMembers({ owner: host, members: [] })).household.id
      : undefined;
    const eventId = await createdEventId(host, {
      householdId,
      schedulingMode: EventSchedulingMode.MultiDay,
      policy: { gameAdditionMode: GameAdditionMode.Direct },
    });
    const hostAttendee = await db().client.eventAttendee.findFirstOrThrow({
      where: { eventId, userId: host.user.id },
      select: { id: true },
    });
    const guestAttendeeId = attendeeEnvelope(
      await request(baseUrl).post(attendeesPath(eventId)).set(host.headers).send(guest('Sam')).expect(201),
      'POST /api/events/:eventId/attendees as the host',
    ).id;

    const [proposed, confirmed] = await Promise.all(
      [OccurrenceStatus.Proposed, OccurrenceStatus.Confirmed].map((status) =>
        db().client.eventOccurrence.create({ data: { eventId, status }, select: { id: true } }),
      ),
    );

    const nominated = async (status: NominationStatus) => {
      const entry = await arrangeListEntry(db().client, eventId, host.user.id);

      return (
        await db().client.eventGameNomination.create({
          data: {
            eventId,
            platformGameId: entry.platformGameId,
            suppliedFromId: entry.suppliedById,
            nominatedById: hostAttendee.id,
            status,
          },
          select: { id: true },
        })
      ).id;
    };

    return {
      host,
      eventId,
      householdId,
      hostAttendeeId: hostAttendee.id,
      guestAttendeeId,
      proposedId: proposed.id,
      confirmedId: confirmed.id,
      openNominationId: await nominated(NominationStatus.Open),
      awaitingNominationId: await nominated(NominationStatus.AwaitingApproval),
      toNominate: await arrangeListEntry(db().client, eventId, host.user.id),
      toDirectAdd: await arrangeListEntry(db().client, eventId, host.user.id),
      toTakeBack: await arrangeListEntry(db().client, eventId, host.user.id),
      toOffer: await arrangeCollectionEntry(db().client, host.user.id, Reach.Private),
    };
  };

  /** Each write beneath the event, as the host sends it. */
  const writes: readonly EventWrite[] = [
    // Dates.
    {
      route: 'POST /occurrences (add a date)',
      send: ({ host, eventId }) =>
        request(baseUrl)
          .post(`${eventPath(eventId)}/occurrences`)
          .set(host.headers)
          .send({ startDate: hoursFromNow(48) }),
    },
    {
      route: 'PATCH /occurrences/:id (edit a date)',
      send: ({ host, eventId, proposedId }) =>
        request(baseUrl).patch(occurrencePath(eventId, proposedId)).set(host.headers).send({ label: 'Too late' }),
    },
    {
      route: 'DELETE /occurrences/:id (remove a date)',
      send: ({ host, eventId, proposedId }) =>
        request(baseUrl).delete(occurrencePath(eventId, proposedId)).set(host.headers),
    },
    {
      route: 'POST /occurrences/:id/confirm',
      send: ({ host, eventId, proposedId }) =>
        request(baseUrl)
          .post(`${occurrencePath(eventId, proposedId)}/confirm`)
          .set(host.headers),
    },
    {
      route: 'POST /occurrences/:id/decline',
      send: ({ host, eventId, proposedId }) =>
        request(baseUrl)
          .post(`${occurrencePath(eventId, proposedId)}/decline`)
          .set(host.headers),
    },
    {
      route: 'POST /occurrences/:id/cancel',
      send: ({ host, eventId, confirmedId }) =>
        request(baseUrl)
          .post(`${occurrencePath(eventId, confirmedId)}/cancel`)
          .set(host.headers)
          .send({}),
    },
    {
      route: 'POST /occurrences/:id/availability',
      send: ({ host, eventId, proposedId }) =>
        request(baseUrl)
          .post(`${occurrencePath(eventId, proposedId)}/availability`)
          .set(host.headers)
          .send({ response: AvailabilityResponse.Available }),
    },
    // Nominations.
    {
      route: 'POST /nominations (nominate)',
      send: ({ host, eventId, toNominate }) =>
        request(baseUrl)
          .post(`${eventPath(eventId)}/nominations`)
          .set(host.headers)
          .send({ platformGameId: toNominate.platformGameId, suppliedFromId: toNominate.suppliedById }),
    },
    {
      route: 'POST /nominations/direct-add',
      send: ({ host, eventId, toDirectAdd }) =>
        request(baseUrl)
          .post(`${eventPath(eventId)}/nominations/direct-add`)
          .set(host.headers)
          .send(toDirectAdd),
    },
    {
      route: 'PATCH /nominations/:id/withdraw',
      send: ({ host, eventId, openNominationId }) =>
        request(baseUrl)
          .patch(`${nominationPath(eventId, openNominationId)}/withdraw`)
          .set(host.headers),
    },
    {
      route: 'POST /nominations/:id/votes',
      send: ({ host, eventId, openNominationId }) =>
        request(baseUrl)
          .post(`${nominationPath(eventId, openNominationId)}/votes`)
          .set(host.headers)
          .send({ voteType: VoteType.For }),
    },
    {
      route: 'POST /nominations/:id/resolve',
      send: ({ host, eventId, openNominationId }) =>
        request(baseUrl)
          .post(`${nominationPath(eventId, openNominationId)}/resolve`)
          .set(host.headers),
    },
    {
      route: 'POST /nominations/:id/approve',
      send: ({ host, eventId, awaitingNominationId }) =>
        request(baseUrl)
          .post(`${nominationPath(eventId, awaitingNominationId)}/approve`)
          .set(host.headers),
    },
    {
      route: 'POST /nominations/:id/reject',
      send: ({ host, eventId, awaitingNominationId }) =>
        request(baseUrl)
          .post(`${nominationPath(eventId, awaitingNominationId)}/reject`)
          .set(host.headers),
    },
    // Attendees.
    {
      route: 'POST /attendees (add an attendee)',
      send: ({ host, eventId }) =>
        request(baseUrl).post(attendeesPath(eventId)).set(host.headers).send(guest('Too late')),
    },
    {
      route: 'DELETE /attendees/:id (remove an attendee)',
      send: ({ host, eventId, guestAttendeeId }) =>
        request(baseUrl)
          .delete(`${attendeesPath(eventId)}/${guestAttendeeId}`)
          .set(host.headers),
    },
    {
      route: 'PATCH /attendees/:id/status (RSVP)',
      send: ({ host, eventId, hostAttendeeId }) =>
        request(baseUrl)
          .patch(`${attendeesPath(eventId)}/${hostAttendeeId}/status`)
          .set(host.headers)
          .send({ status: EventParticipationStatus.NotAttending }),
    },
    {
      route: 'POST /attendees/:id/games (offer a game)',
      send: ({ host, eventId, hostAttendeeId, toOffer }) =>
        request(baseUrl)
          .post(attendeeGamesPath(eventId, hostAttendeeId))
          .set(host.headers)
          .send({ collectionId: toOffer }),
    },
    {
      route: 'POST /attendees/:id/games/batch (offer several games)',
      send: ({ host, eventId, hostAttendeeId, toOffer }) =>
        request(baseUrl)
          .post(offerGamesPath(eventId, hostAttendeeId))
          .set(host.headers)
          .send({ items: [{ collectionId: toOffer }] }),
    },
    {
      route: 'DELETE /attendees/:id/games/:gameListId (take a game back)',
      send: ({ host, eventId, hostAttendeeId, toTakeBack }) =>
        request(baseUrl)
          .delete(`${attendeeGamesPath(eventId, hostAttendeeId)}/${toTakeBack.suppliedById}`)
          .set(host.headers),
    },
  ];

  return { arrange, rowsBeneath, writes };
}
