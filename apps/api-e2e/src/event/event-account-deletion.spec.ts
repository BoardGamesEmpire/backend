import { AvailabilityResponse, GameAdditionMode, OccurrenceStatus, Reach, SystemRole } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { arrangeCollectionEntry } from '../game-collection/game-collection-fixtures';
import { accountRemover, raceAccountDeletion } from '../support/account-deletion-race';
import { requireBaseUrl } from '../support/e2e-env';
import type { BarrierConnection } from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeOfferedGame } from './event-fixtures';
import { createEventInviteClient, inviteAndAccept } from './event-join';
import { attendeesPath, createEventClient, EVENTS_PATH } from './event-request';

/**
 * An event write beside the deletion of an account it touches (#1655).
 *
 * The deletion locks the user's row, then follows its foreign keys: attendee
 * rows, events, collection entries and the offers behind them, invites, then
 * dates. A write that takes two of those in another order deadlocks with it.
 * Each case stops the deletion at one of them, sends the write, and lets both
 * go: the deletion completes, and the write answers as if it had come after.
 */
describe("an event write beside an account's deletion (#1655)", () => {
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
  const { accept, invite, sentInvite } = createEventInviteClient(baseUrl);

  const holdAttendee = (attendeeId: string) => (holder: BarrierConnection) =>
    holder.query('SELECT id FROM event_attendees WHERE id = $1 FOR SHARE', [attendeeId]);

  const holdCollectionEntry = (entryId: string) => (holder: BarrierConnection) =>
    holder.query('SELECT id FROM game_collections WHERE id = $1 FOR SHARE', [entryId]);

  /** The user is gone, and their sign-in methods with them. */
  const expectRemoved = async (user: AuthenticatedActor) =>
    expect(
      await Promise.all([
        db.client.user.count({ where: { id: user.user.id } }),
        db.client.account.count({ where: { userId: user.user.id } }),
      ]),
    ).toEqual([0, 0]);

  it('a host removes them from an event they cancelled', async () => {
    const remove = await accountRemover(baseUrl, actors);
    const [host, leaver] = [await actors.user(), await actors.user()];
    const eventId = await createdEventId(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, leaver, eventId, SystemRole.EventCoHost);
    await request(baseUrl).post(`${EVENTS_PATH}/${eventId}/cancel`).set(leaver.headers).send({}).expect(200);

    const { removal, written } = await raceAccountDeletion({
      hold: holdAttendee(attendeeId),
      remove: () => remove(leaver.user.id),
      write: () =>
        request(baseUrl)
          .delete(`${attendeesPath(eventId)}/${attendeeId}`)
          .set(host.headers),
    });

    expect([removal.status, written.status]).toEqual([200, 200]);
    await expectRemoved(leaver);
    // The event stays cancelled; only who cancelled it goes.
    expect(
      await db.client.event.findUniqueOrThrow({ where: { id: eventId }, select: { cancelledById: true } }),
    ).toEqual({ cancelledById: null });
  });

  it('they accept an invite', async () => {
    const remove = await accountRemover(baseUrl, actors);
    const [host, invitee] = [await actors.user(), await actors.user()];
    const eventId = await createdEventId(host);
    const sent = await sentInvite(host, eventId, { userId: invitee.user.id, role: SystemRole.EventParticipant });
    const entryId = await arrangeCollectionEntry(db.client, invitee.user.id, Reach.Private);

    const { removal, written } = await raceAccountDeletion({
      hold: holdCollectionEntry(entryId),
      remove: () => remove(invitee.user.id),
      write: () => accept(invitee, sent.id),
    });

    expect([removal.status, written.status]).toEqual([200, 404]);
    await expectRemoved(invitee);
    expect(await db.client.eventAttendee.count({ where: { eventId } })).toBe(1);
  });

  // The create stamps the old invite Expired before it inserts the new one.
  it('a host invites them again after their invite ran out', async () => {
    const remove = await accountRemover(baseUrl, actors);
    const [host, invitee] = [await actors.user(), await actors.user()];
    const eventId = await createdEventId(host);
    const body = { userId: invitee.user.id, role: SystemRole.EventParticipant };
    const { id } = await sentInvite(host, eventId, body);
    await db.client.invite.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const entryId = await arrangeCollectionEntry(db.client, invitee.user.id, Reach.Private);

    const { removal, written } = await raceAccountDeletion({
      hold: holdCollectionEntry(entryId),
      remove: () => remove(invitee.user.id),
      write: () => invite(host, eventId, body),
    });

    expect([removal.status, written.status]).toEqual([200, 404]);
    await expectRemoved(invitee);
    expect(await db.client.invite.count({ where: { eventId } })).toBe(1);
  });

  it('someone nominates a game they offered', async () => {
    const remove = await accountRemover(baseUrl, actors);
    const [host, owner] = [await actors.user(), await actors.user()];
    const eventId = await createdEventId(host, { policy: { gameAdditionMode: GameAdditionMode.RequiresVote } });
    await inviteAndAccept(baseUrl, host, owner, eventId);
    const { collectionId, entryId, platformGameId } = await arrangeOfferedGame(db.client, {
      eventId,
      ownerId: owner.user.id,
    });

    const { removal, written } = await raceAccountDeletion({
      hold: holdCollectionEntry(collectionId),
      remove: () => remove(owner.user.id),
      write: () =>
        request(baseUrl)
          .post(`${EVENTS_PATH}/${eventId}/nominations`)
          .set(host.headers)
          .send({ platformGameId, suppliedFromId: entryId }),
    });

    expect([removal.status, written.status]).toEqual([200, 404]);
    await expectRemoved(owner);
    expect(await db.client.eventGameNomination.count({ where: { eventId } })).toBe(0);
  });

  it('they vote on a date they opened', async () => {
    const remove = await accountRemover(baseUrl, actors);
    const [host, voter] = [await actors.user(), await actors.user()];
    const eventId = await createdEventId(host);
    await inviteAndAccept(baseUrl, host, voter, eventId);
    // Arranged, since a date takes votes only while it is proposed.
    const { id: occurrenceId } = await db.client.eventOccurrence.create({
      data: { eventId, status: OccurrenceStatus.Proposed, openedById: voter.user.id },
      select: { id: true },
    });
    const entryId = await arrangeCollectionEntry(db.client, voter.user.id, Reach.Private);

    const { removal, written } = await raceAccountDeletion({
      hold: holdCollectionEntry(entryId),
      remove: () => remove(voter.user.id),
      write: () =>
        request(baseUrl)
          .post(`${EVENTS_PATH}/${eventId}/occurrences/${occurrenceId}/availability`)
          .set(voter.headers)
          .send({ response: AvailabilityResponse.Available }),
    });

    expect(removal.status).toBe(200);
    // Their attendee row outlives the account, so the vote may stand or be
    // refused. What it must not do is fail, or lose a deadlock.
    expect(written.status).toBeLessThan(500);
    expect(written.status).not.toBe(409);
    await expectRemoved(voter);
  });
});
