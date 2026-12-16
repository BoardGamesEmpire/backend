import {
  AvailabilityResponse,
  EventParticipationStatus,
  FriendshipStatus,
  OccurrenceStatus,
  Reach,
  SystemRole,
} from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { arrangeExtendedNetwork, arrangeFriendship, befriend, createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeListEntry } from './event-fixtures';
import { createEventInviteClient, inviteAndAccept } from './event-join';
import { createEventClient, EVENTS_PATH } from './event-request';
import type { ListEventsEnvelope } from './event-wire';
import {
  availabilitySummaryEnvelope,
  eventDetailEnvelope,
  eventEnvelope,
  eventGameEnvelope,
  listEventsEnvelope,
  listOccurrencesEnvelope,
  occurrenceEnvelope,
} from './event-wire';

/**
 * What the event reads return, over the real routes (#512).
 *
 * `GET /api/events` lists the events the caller is an attendee of. Until
 * #512 the caller's ceiling was the whole query, so staff were listed every
 * event on the server, a household member every event in their households,
 * and a friend their friends' `Friends`-visible events. Each narrowing below
 * follows a by-id read showing the same caller still reads the event the list
 * leaves out: narrowed out of the list, not withdrawn. Without that control, a
 * list that lost the event because the caller lost all access to it would
 * pass too.
 *
 * Events are created through `POST /api/events`, so the host's attendee row
 * is the one the create path writes. The event reads are not response-cached
 * (#530), and the reads after a write are pinned in
 * `event-read-after-write.spec.ts`; no test here lists for an actor before
 * the writes that list must reflect all the same.
 */
describe('event read scope', () => {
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

  const { createdEventId } = createEventClient(baseUrl);
  const { sentInvite } = createEventInviteClient(baseUrl);

  const readEvent = (actor: AuthenticatedActor, eventId: string) =>
    request(baseUrl).get(`${EVENTS_PATH}/${eventId}`).set(actor.headers);

  const listEvents = (actor: AuthenticatedActor) => request(baseUrl).get(EVENTS_PATH).set(actor.headers);

  const addAttendee = (actor: AuthenticatedActor, eventId: string, body: Record<string, unknown>) =>
    request(baseUrl).post(`${EVENTS_PATH}/${eventId}/attendees`).set(actor.headers).send(body);

  const readSummary = (actor: AuthenticatedActor, eventId: string) =>
    request(baseUrl).get(`${EVENTS_PATH}/${eventId}/occurrences/summary/availability`).set(actor.headers);

  const listOccurrences = (actor: AuthenticatedActor, eventId: string) =>
    request(baseUrl).get(`${EVENTS_PATH}/${eventId}/occurrences`).set(actor.headers);

  const readOccurrence = (actor: AuthenticatedActor, eventId: string, occurrenceId: string) =>
    request(baseUrl).get(`${EVENTS_PATH}/${eventId}/occurrences/${occurrenceId}`).set(actor.headers);

  /** Sorted, since the assertions are about which events, not their order. */
  const idsOf = (page: ListEventsEnvelope) => page.events.map((event) => event.id).sort();

  describe('listing events (#512)', () => {
    it('lists the events a caller is an attendee of, hosts included, whatever their RSVP', async () => {
      const host = await actors.user();
      const attendee = await actors.user();
      const decliner = await actors.user();
      const invitee = await actors.user();
      const firstId = await createdEventId(host);
      const secondId = await createdEventId(host);

      await inviteAndAccept(baseUrl, host, attendee, firstId);
      const declined = await inviteAndAccept(baseUrl, host, decliner, firstId);
      await request(baseUrl)
        .patch(`${EVENTS_PATH}/${firstId}/attendees/${declined.attendeeId}/status`)
        .set(decliner.headers)
        .send({ status: EventParticipationStatus.NotAttending })
        .expect(200);

      const hostPage = listEventsEnvelope(await listEvents(host).expect(200), 'GET /api/events as the host');
      expect(idsOf(hostPage)).toEqual([firstId, secondId].sort());
      expect(hostPage.total).toBe(2);

      // A declined event still listed: the RSVP changes the row's status and
      // never the event role on it.
      const attendees = [
        ['an attendee', attendee],
        ['an attendee who declined', decliner],
      ] as const;

      for (const [who, actor] of attendees) {
        const page = listEventsEnvelope(await listEvents(actor).expect(200), `GET /api/events as ${who}`);
        expect(idsOf(page)).toEqual([firstId]);
        expect(page.total).toBe(1);
      }

      // Someone invited is no attendee until they accept (#742), so the event
      // is not theirs to list yet.
      await sentInvite(host, firstId, { userId: invitee.user.id });
      const invitedPage = listEventsEnvelope(await listEvents(invitee).expect(200), 'GET /api/events as an invitee');
      expect(idsOf(invitedPage)).toEqual([]);
    });

    it('lists staff only the events they attend, while each still reads a stranger’s event by id', async () => {
      const [serverOwner, admin, moderator, plainUser, stranger] = await Promise.all([
        actors.owner(),
        actors.admin(),
        actors.moderator(),
        actors.user(),
        actors.user(),
      ]);

      const strangersId = await createdEventId(stranger);
      const staff = [
        ['an admin', admin, await createdEventId(admin)],
        ['a moderator', moderator, await createdEventId(moderator)],
        ["the server's Owner", serverOwner, await createdEventId(serverOwner)],
      ] as const;

      // The control. Admin and Moderator read the stranger's event through
      // `read:public_content`, and the Owner through `manage:all`. A plain user
      // is refused the same event, so the reads above come from the staff
      // grants and not from the event being open to everyone.
      for (const [who, actor] of staff) {
        const read = eventEnvelope(await readEvent(actor, strangersId).expect(200), `GET /api/events/:id as ${who}`);
        expect(read.id).toBe(strangersId);
      }

      await readEvent(plainUser, strangersId).expect(404);

      for (const [who, actor, ownId] of staff) {
        const page = listEventsEnvelope(await listEvents(actor).expect(200), `GET /api/events as ${who}`);
        expect(idsOf(page)).toEqual([ownId]);
        expect(page.total).toBe(1);
      }
    });

    it("leaves a household event out of a member's list when they don't attend it, though they read it by id", async () => {
      const owner = await actors.user();
      const member = await actors.user();
      const { household } = await actors.householdWithMembers({
        owner,
        members: [{ actor: member, role: SystemRole.HouseholdMember }],
      });

      const householdEventId = await createdEventId(owner, { householdId: household.id });
      const ownId = await createdEventId(member);

      // Control: the member reads it through the household grant.
      const read = eventEnvelope(
        await readEvent(member, householdEventId).expect(200),
        'GET /api/events/:id as a household member',
      );
      expect(read.id).toBe(householdEventId);

      const page = listEventsEnvelope(await listEvents(member).expect(200), 'GET /api/events as a household member');
      expect(idsOf(page)).toEqual([ownId]);
      expect(page.total).toBe(1);
    });

    it("leaves a friend's Friends-visible event out of the list, though the friend reads it by id", async () => {
      const friend = await actors.user();
      const viewer = await actors.user();
      await befriend(db.client, viewer, friend);

      const friendsEventId = await createdEventId(friend, { reach: Reach.Friends });
      const ownId = await createdEventId(viewer);

      // Control: the viewer reads it through `read:event:friends`.
      const read = eventEnvelope(
        await readEvent(viewer, friendsEventId).expect(200),
        'GET /api/events/:id as a friend',
      );
      expect(read.id).toBe(friendsEventId);

      const page = listEventsEnvelope(await listEvents(viewer).expect(200), 'GET /api/events as a friend');
      expect(idsOf(page)).toEqual([ownId]);
      expect(page.total).toBe(1);
    });
  });

  describe('the availability summary (#512)', () => {
    it("counts nothing on an event the caller can't read, and every attendee and vote for its host", async () => {
      const host = await actors.user();
      const invitee = await actors.user();
      const outsider = await actors.user();
      const eventId = await createdEventId(host);
      const outsidersEventId = await createdEventId(outsider);
      const accepted = { id: (await inviteAndAccept(baseUrl, host, invitee, eventId)).attendeeId };

      // Added by name, with no account: its RSVP stays Invited, which the
      // summary counts in its own bucket, the one an accepted invite no
      // longer fills (#742).
      await addAttendee(host, eventId, {
        guestName: 'Someone without an account',
        guestEmail: `e2e-guest-${randomUUID().slice(0, 8)}@example.com`,
      }).expect(201);

      // Proposed, so it is open for availability votes: in the event's
      // default Fixed scheduling mode an occurrence is otherwise created
      // Confirmed.
      const occurrence = occurrenceEnvelope(
        await request(baseUrl)
          .post(`${EVENTS_PATH}/${eventId}/occurrences`)
          .set(host.headers)
          .send({ label: 'Saturday', status: OccurrenceStatus.Proposed })
          .expect(201),
        'POST /api/events/:eventId/occurrences as the host',
      );
      const votes = [
        [host, AvailabilityResponse.Available],
        [invitee, AvailabilityResponse.Unavailable],
      ] as const;

      for (const [voter, response] of votes) {
        await request(baseUrl)
          .post(`${EVENTS_PATH}/${eventId}/occurrences/${occurrence.id}/availability`)
          .set(voter.headers)
          .send({ response })
          .expect(201);
      }

      // Control: the host counts all three attendees, and both votes, which
      // come from a read of their own.
      const own = availabilitySummaryEnvelope(
        await readSummary(host, eventId).expect(200),
        'GET /api/events/:eventId/occurrences/summary/availability as the host',
      );
      expect(own.attendees).toEqual({
        total: 3,
        registered: 2,
        guests: 1,
        // Accepting the invite left the second attendee Attending (#742).
        byStatus: { attending: 2, invited: 1, maybe: 0, notAttending: 0 },
      });
      // The attendee added by name holds no account to vote from.
      expect(own.eligibleVoters).toBe(2);
      // The entry names a date nobody has opened, so it isn't live and has no
      // end yet (#1747).
      expect(own.occurrences).toEqual([
        expect.objectContaining({
          occurrenceId: occurrence.id,
          available: 1,
          maybe: 0,
          unavailable: 1,
          totalVotes: 2,
          pendingVotes: 0,
          participationRate: 1,
          liveState: 'NotOpen',
          endsAt: null,
        }),
      ]);
      expect(own.occurrences[0]?.voters).toContainEqual({
        attendeeId: accepted.id,
        response: AvailabilityResponse.Unavailable,
        eligible: true,
      });

      // Control: the outsider passes the route's check, which asks only whether
      // they may read availability votes on some event. Their own event's
      // summary counts them. The event itself is not theirs to read.
      const outsidersOwn = availabilitySummaryEnvelope(
        await readSummary(outsider, outsidersEventId).expect(200),
        "GET /api/events/:eventId/occurrences/summary/availability for the outsider's own event",
      );
      expect(outsidersOwn.attendees.total).toBe(1);
      await readEvent(outsider, eventId).expect(404);

      const other = availabilitySummaryEnvelope(
        await readSummary(outsider, eventId).expect(200),
        "GET /api/events/:eventId/occurrences/summary/availability for another host's event",
      );
      expect(other.attendees).toEqual({
        total: 0,
        registered: 0,
        guests: 0,
        byStatus: { attending: 0, invited: 0, maybe: 0, notAttending: 0 },
      });
      expect(other.eligibleVoters).toBe(0);
      expect(other.occurrences).toEqual([]);
    });
  });

  /**
   * #560. The event read embedded the event's occurrences, attendees and
   * policy, and the occurrence reads embedded each occurrence's votes and
   * games, so each went to whoever could read the parent. A friend of the
   * host, or a household guest, was served every attendee, with the email
   * address of each guest who has no account. Each part is now a read of its
   * own, under its own type's ceiling. A friend and a household guest are
   * served an event's dates and rules, and nothing that says who attends it.
   *
   * Each test reads only after the writes it depends on, so a read served
   * from the response cache could not pass one.
   */
  describe('the parts of an event each reader is served (#560)', () => {
    /**
     * An event with one Proposed occurrence, an account-less guest whose email
     * is on their attendee row, the host's availability vote, and a game on
     * the occurrence: one row of every part a reader may or may not get.
     */
    async function arrangeEvent(host: AuthenticatedActor, body: Record<string, unknown> = {}) {
      const eventId = await createdEventId(host, body);
      const occurrenceId = occurrenceEnvelope(
        await request(baseUrl)
          .post(`${EVENTS_PATH}/${eventId}/occurrences`)
          .set(host.headers)
          .send({ label: 'Saturday', status: OccurrenceStatus.Proposed })
          .expect(201),
        'POST /api/events/:eventId/occurrences as the host',
      ).id;

      const guestEmail = `e2e-guest-${randomUUID().slice(0, 8)}@example.com`;
      await addAttendee(host, eventId, { guestName: 'A guest without an account', guestEmail }).expect(201);

      await request(baseUrl)
        .post(`${EVENTS_PATH}/${eventId}/occurrences/${occurrenceId}/availability`)
        .set(host.headers)
        .send({ response: AvailabilityResponse.Available })
        .expect(201);

      eventGameEnvelope(
        await request(baseUrl)
          .post(`${EVENTS_PATH}/${eventId}/nominations/direct-add`)
          .set(host.headers)
          .send({ ...(await arrangeListEntry(db.client, eventId, host.user.id)), occurrenceId })
          .expect(201),
        'POST /api/events/:eventId/nominations/direct-add as the host',
      );

      return { eventId, occurrenceId, guestEmail };
    }

    it("serves a friend of the host the event's occurrences and policy, and none of its attendees", async () => {
      const host = await actors.user();
      const friend = await actors.user();
      await befriend(db.client, friend, host);
      const { eventId, occurrenceId, guestEmail } = await arrangeEvent(host, { reach: Reach.Friends });

      // Control: the host is served every attendee, the guest's email with
      // them, so the friend's empty list below is the friend's ceiling.
      const own = eventDetailEnvelope(await readEvent(host, eventId).expect(200), 'GET /api/events/:id as the host');
      expect(own.attendees).toHaveLength(2);
      expect(own.attendees.map((attendee) => attendee.guestEmail)).toContain(guestEmail);

      const response = await readEvent(friend, eventId).expect(200);
      const read = eventDetailEnvelope(response, 'GET /api/events/:id as a friend of the host');
      expect(read.occurrences.map((occurrence) => occurrence.id)).toEqual([occurrenceId]);
      expect(read.policy?.eventId).toBe(eventId);
      expect(read.attendees).toEqual([]);
      expect(JSON.stringify(response.body)).not.toContain(guestEmail);
    });

    // The ladder reads upwards (#495). The event, occurrence and policy rules
    // once tested `Friends` alone, so an event widened past it hid from the
    // host's friends. Created at its reach through the route, so the DTO's
    // acceptance is part of the test (#496). A friend reading a `Public` event
    // can't tell the friends rule from the public one, so `Public` is pinned on
    // a stranger below. The extended network admits a friend through the same
    // friends permissions (#497).
    it.each([Reach.FriendsOfFriends, Reach.ExtendedNetwork])(
      "serves a friend of the host a %s event's occurrences and policy, and still refuses a stranger",
      async (reach) => {
        const host = await actors.user();
        const friend = await actors.user();
        const stranger = await actors.user();
        await befriend(db.client, friend, host);
        const { eventId, occurrenceId, guestEmail } = await arrangeEvent(host, { reach });

        const response = await readEvent(friend, eventId).expect(200);
        const read = eventDetailEnvelope(response, `GET /api/events/:id as a friend of the host, at ${reach}`);
        expect(read.occurrences.map((occurrence) => occurrence.id)).toEqual([occurrenceId]);
        expect(read.policy?.eventId).toBe(eventId);
        expect(read.attendees).toEqual([]);
        expect(JSON.stringify(response.body)).not.toContain(guestEmail);

        await readOccurrence(friend, eventId, occurrenceId).expect(200);

        await readEvent(stranger, eventId).expect(404);
      },
    );

    // Two viewers reach the host through the same friend, so the blocked one's
    // refusal is the block and nothing else (#496).
    it.each([Reach.FriendsOfFriends])(
      "serves a friend of the host's friend a %s event's occurrences and policy, and refuses one the host has blocked",
      async (reach) => {
        const [host, sharedFriend, viewer, blockedViewer] = await Promise.all(
          Array.from({ length: 4 }, () => actors.user()),
        );
        await befriend(db.client, sharedFriend, host);
        await befriend(db.client, viewer, sharedFriend);
        await befriend(db.client, blockedViewer, sharedFriend);
        await arrangeFriendship(db.client, host, blockedViewer, FriendshipStatus.Blocked);
        const { eventId, occurrenceId, guestEmail } = await arrangeEvent(host, { reach });

        const response = await readEvent(viewer, eventId).expect(200);
        const read = eventDetailEnvelope(response, `GET /api/events/:id as a friend of a friend, at ${reach}`);
        expect(read.occurrences.map((occurrence) => occurrence.id)).toEqual([occurrenceId]);
        expect(read.policy?.eventId).toBe(eventId);
        expect(read.attendees).toEqual([]);
        expect(JSON.stringify(response.body)).not.toContain(guestEmail);

        await readOccurrence(viewer, eventId, occurrenceId).expect(200);

        await readEvent(blockedViewer, eventId).expect(404);
      },
    );

    // The extended network rows stand in for the friendships the worker job reads
    // (#497). Two viewers sit three steps from the host, so the blocked one's
    // refusal is the block, which the permissions read from the friendships
    // before any job runs. A direct friend with no extended network row reads it
    // through the friends permissions. Created at its reach through the route.
    it("serves a reader three steps from the host an ExtendedNetwork event's occurrences and policy, and refuses one the host has blocked (#497)", async () => {
      const [host, friend, viewer, blockedViewer, stranger] = await Promise.all(
        Array.from({ length: 5 }, () => actors.user()),
      );
      await befriend(db.client, friend, host);
      await arrangeExtendedNetwork(db.client, host, viewer, 3);
      await arrangeExtendedNetwork(db.client, host, blockedViewer, 3);
      await arrangeFriendship(db.client, host, blockedViewer, FriendshipStatus.Blocked);
      const { eventId, occurrenceId, guestEmail } = await arrangeEvent(host, { reach: Reach.ExtendedNetwork });

      for (const [who, actor] of [
        ['a friend of the host', friend],
        ['a reader three steps from the host', viewer],
      ] as const) {
        const response = await readEvent(actor, eventId).expect(200);
        const read = eventDetailEnvelope(response, `GET /api/events/:id as ${who}, at ExtendedNetwork`);
        expect(read.occurrences.map((occurrence) => occurrence.id)).toEqual([occurrenceId]);
        expect(read.policy?.eventId).toBe(eventId);
        expect(read.attendees).toEqual([]);
        expect(JSON.stringify(response.body)).not.toContain(guestEmail);

        await readOccurrence(actor, eventId, occurrenceId).expect(200);
      }

      await readEvent(blockedViewer, eventId).expect(404);
      await readEvent(stranger, eventId).expect(404);
    });

    // Each wider rung keeps to its own permissions: friends of friends are
    // read from the friendships, and the extended network rows open only the extended
    // network's rung (#497).
    it('refuses a FriendsOfFriends event to a reader only the extended network table puts three steps from the host (#497)', async () => {
      const [host, viewer] = await Promise.all([actors.user(), actors.user()]);
      await arrangeExtendedNetwork(db.client, host, viewer, 3);
      const { eventId } = await arrangeEvent(host, { reach: Reach.FriendsOfFriends });

      await readEvent(viewer, eventId).expect(404);

      // The control: the same reader reads it once it reaches the extended network.
      await db.client.event.update({ where: { id: eventId }, data: { reach: Reach.ExtendedNetwork } });
      await readEvent(viewer, eventId).expect(200);
    });

    it("serves any signed-in user a Public event's occurrences and policy, and none of its attendees", async () => {
      const host = await actors.user();
      const stranger = await actors.user();
      // Created at `Public` through the route, so the DTO's acceptance is part
      // of the test.
      const { eventId, occurrenceId, guestEmail } = await arrangeEvent(host, { reach: Reach.Public });

      const response = await readEvent(stranger, eventId).expect(200);
      const read = eventDetailEnvelope(response, 'GET /api/events/:id as a stranger to a Public event');
      expect(read.occurrences.map((occurrence) => occurrence.id)).toEqual([occurrenceId]);
      expect(read.policy?.eventId).toBe(eventId);
      expect(read.attendees).toEqual([]);
      expect(JSON.stringify(response.body)).not.toContain(guestEmail);

      // The occurrence routes serve the occurrence without the host's vote or
      // the game, each of which names an attendee.
      const page = listOccurrencesEnvelope(
        await listOccurrences(stranger, eventId).expect(200),
        'GET /api/events/:eventId/occurrences as a stranger to a Public event',
      );
      expect(page.occurrences.map(({ id, availabilityVotes, games }) => ({ id, availabilityVotes, games }))).toEqual([
        { id: occurrenceId, availabilityVotes: [], games: [] },
      ]);
      const occurrence = occurrenceEnvelope(
        await readOccurrence(stranger, eventId, occurrenceId).expect(200),
        'GET /api/events/:eventId/occurrences/:occurrenceId as a stranger to a Public event',
      );
      expect(occurrence).toEqual(expect.objectContaining({ id: occurrenceId, availabilityVotes: [], games: [] }));

      // No attendee read reaches a public reader, so the guard refuses the
      // list. Control: the host is served it.
      await request(baseUrl).get(`${EVENTS_PATH}/${eventId}/attendees`).set(host.headers).expect(200);
      await request(baseUrl).get(`${EVENTS_PATH}/${eventId}/attendees`).set(stranger.headers).expect(403);
    });

    it('refuses an anonymous user a Public event', async () => {
      const host = await actors.user();
      const { eventId } = await arrangeEvent(host, { reach: Reach.Public });
      const anonymous = await actors.anonymous();

      await readEvent(host, eventId).expect(200);
      await readEvent(anonymous, eventId).expect(403);
    });

    it('answers 404 to a stranger once a Public event is deleted', async () => {
      const host = await actors.user();
      const stranger = await actors.user();
      const { eventId } = await arrangeEvent(host, { reach: Reach.Public });

      await readEvent(stranger, eventId).expect(200);
      await db.client.event.update({ where: { id: eventId }, data: { deletedAt: new Date() } });
      await readEvent(stranger, eventId).expect(404);
    });

    it("serves a household guest the household event's occurrences and policy, and none of its attendees", async () => {
      const owner = await actors.user();
      const member = await actors.user();
      const guest = await actors.user();
      const { household } = await actors.householdWithMembers({
        owner,
        members: [
          { actor: member, role: SystemRole.HouseholdMember },
          { actor: guest, role: SystemRole.HouseholdGuest },
        ],
      });
      const { eventId, occurrenceId, guestEmail } = await arrangeEvent(owner, { householdId: household.id });

      // Control: a member is served the attendees through the household
      // grant, so the guest's empty list is the guest's ceiling.
      const asMember = eventDetailEnvelope(
        await readEvent(member, eventId).expect(200),
        'GET /api/events/:id as a household member',
      );
      expect(asMember.attendees).toHaveLength(2);

      const response = await readEvent(guest, eventId).expect(200);
      const read = eventDetailEnvelope(response, 'GET /api/events/:id as a household guest');
      expect(read.occurrences.map((occurrence) => occurrence.id)).toEqual([occurrenceId]);
      expect(read.policy?.eventId).toBe(eventId);
      expect(read.attendees).toEqual([]);
      expect(JSON.stringify(response.body)).not.toContain(guestEmail);

      // The occurrence routes, which the guest's new grant opens, serve the
      // occurrence without its vote or game.
      const page = listOccurrencesEnvelope(
        await listOccurrences(guest, eventId).expect(200),
        'GET /api/events/:eventId/occurrences as a household guest',
      );
      expect(page.occurrences.map(({ id, availabilityVotes, games }) => ({ id, availabilityVotes, games }))).toEqual([
        { id: occurrenceId, availabilityVotes: [], games: [] },
      ]);
    });

    it("serves an attendee the event's occurrences, attendees and policy", async () => {
      const host = await actors.user();
      const invitee = await actors.user();
      const { eventId, occurrenceId } = await arrangeEvent(host);
      await inviteAndAccept(baseUrl, host, invitee, eventId);

      const read = eventDetailEnvelope(
        await readEvent(invitee, eventId).expect(200),
        'GET /api/events/:id as an attendee who accepted an invite',
      );
      expect(read.occurrences.map((occurrence) => occurrence.id)).toEqual([occurrenceId]);
      expect(read.policy?.eventId).toBe(eventId);
      expect(read.attendees.map((attendee) => attendee.userId).sort()).toEqual(
        [host.user.id, invitee.user.id, null].sort(),
      );
    });

    it("serves a friend of the host the event's occurrences without their votes or games", async () => {
      const host = await actors.user();
      const friend = await actors.user();
      await befriend(db.client, friend, host);
      const { eventId, occurrenceId } = await arrangeEvent(host, { reach: Reach.Friends });

      // Control: the host is served the vote and the game.
      const own = listOccurrencesEnvelope(
        await listOccurrences(host, eventId).expect(200),
        'GET /api/events/:eventId/occurrences as the host',
      );
      expect(
        own.occurrences.map(({ id, availabilityVotes, games }) => [id, availabilityVotes.length, games.length]),
      ).toEqual([[occurrenceId, 1, 1]]);
      expect(own.occurrences[0]?.availabilityVotes[0]?.attendee.userId).toBe(host.user.id);

      const page = listOccurrencesEnvelope(
        await listOccurrences(friend, eventId).expect(200),
        'GET /api/events/:eventId/occurrences as a friend of the host',
      );
      expect(page.occurrences.map(({ id, availabilityVotes, games }) => ({ id, availabilityVotes, games }))).toEqual([
        { id: occurrenceId, availabilityVotes: [], games: [] },
      ]);

      const read = occurrenceEnvelope(
        await readOccurrence(friend, eventId, occurrenceId).expect(200),
        'GET /api/events/:eventId/occurrences/:occurrenceId as a friend of the host',
      );
      expect(read).toEqual(expect.objectContaining({ id: occurrenceId, availabilityVotes: [], games: [] }));
    });
  });
});
