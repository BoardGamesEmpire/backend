import {
  AvailabilityResponse,
  EventSchedulingMode,
  GameAdditionMode,
  NominationStatus,
  OccurrenceStatus,
  PlatformType,
  ResourceType,
  ScheduledGameRole,
} from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { Barrier } from '../support/lock-barrier';
import { expectBackendsQueuedBehind, expectLockWaiter, withBarrier } from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeListEntry, hoursFromNow } from './event-fixtures';
import { createEventClient, EVENTS_PATH } from './event-request';
import {
  eventDetailEnvelope,
  eventGameEnvelope,
  listOccurrencesEnvelope,
  nominationEnvelope,
  occurrenceEnvelope,
} from './event-wire';

/**
 * What the occurrence routes serve, over the real routes (#558).
 *
 * Until #558 every occurrence route that serves an occurrence answered 500.
 * The include they share still selected `EventGame` fields a schema change
 * had replaced, and Prisma refuses an invalid include before it sends any
 * SQL, so the routes failed whether or not the event had occurrences.
 * Typecheck missed it because the include was a module constant rather than
 * a fresh literal, and no e2e called the routes.
 *
 * Occurrences, and the game put on one, are written through their routes, so
 * every read below serves rows the API wrote. Only the supplier's game, and
 * its place on their list for the event, are arranged in the database. Each
 * test creates its own event, since an event in the default Fixed scheduling
 * mode holds one occurrence.
 */
describe('event occurrences', () => {
  const baseUrl = requireBaseUrl(process.env);

  /** The audit listener writes after the response; generous for a loaded CI runner. */
  const AUDIT_ROW_LANDS_MS = 5_000;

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

  const occurrencesPath = (eventId: string) => `${EVENTS_PATH}/${eventId}/occurrences`;

  const readOccurrence = (actor: AuthenticatedActor, eventId: string, occurrenceId: string) =>
    request(baseUrl)
      .get(`${occurrencesPath(eventId)}/${occurrenceId}`)
      .set(actor.headers);

  const listOccurrences = (actor: AuthenticatedActor, eventId: string) =>
    request(baseUrl).get(occurrencesPath(eventId)).set(actor.headers);

  const addedOccurrence = async (actor: AuthenticatedActor, eventId: string) =>
    occurrenceEnvelope(
      await request(baseUrl).post(occurrencesPath(eventId)).set(actor.headers).send({ label: 'Saturday' }).expect(201),
      'POST /api/events/:eventId/occurrences',
    );

  /** Puts a game from the host's list on the occurrence, under `sortOrder` when one is given. */
  const directAddedGameId = async (
    actor: AuthenticatedActor,
    eventId: string,
    occurrenceId: string,
    sortOrder?: number,
  ) =>
    eventGameEnvelope(
      await request(baseUrl)
        .post(`${EVENTS_PATH}/${eventId}/nominations/direct-add`)
        .set(actor.headers)
        .send({ ...(await arrangeListEntry(db.client, eventId, actor.user.id)), occurrenceId, sortOrder })
        .expect(201),
      'POST /api/events/:eventId/nominations/direct-add with a sort order',
    ).id;

  it('adds an occurrence, lists it, reads it and updates it', async () => {
    const host = await actors.user();
    const eventId = await createdEventId(host);

    const added = await addedOccurrence(host, eventId);
    // Confirmed: the event is in the default Fixed scheduling mode.
    expect(added).toEqual(
      expect.objectContaining({ eventId, label: 'Saturday', status: OccurrenceStatus.Confirmed, games: [] }),
    );

    const page = listOccurrencesEnvelope(
      await listOccurrences(host, eventId).expect(200),
      'GET /api/events/:eventId/occurrences',
    );
    expect(page.occurrences.map((occurrence) => occurrence.id)).toEqual([added.id]);
    expect(page.total).toBe(1);

    const read = occurrenceEnvelope(
      await readOccurrence(host, eventId, added.id).expect(200),
      'GET /api/events/:eventId/occurrences/:occurrenceId',
    );
    expect(read).toEqual(expect.objectContaining({ id: added.id, label: 'Saturday', games: [] }));

    const updated = occurrenceEnvelope(
      await request(baseUrl)
        .patch(`${occurrencesPath(eventId)}/${added.id}`)
        .set(host.headers)
        .send({ label: 'Saturday evening' })
        .expect(200),
      'PATCH /api/events/:eventId/occurrences/:occurrenceId',
    );
    expect(updated).toEqual(expect.objectContaining({ id: added.id, label: 'Saturday evening', games: [] }));
  });

  // Worked out on read and never stored: a date nobody has opened is not
  // open, and has no end yet. The event's own read serves its dates the same
  // way (#1747).
  it('serves a fresh date as not open, with no end, on its own read and on the event read (#1747)', async () => {
    const host = await actors.user();
    const eventId = await createdEventId(host);
    const added = await addedOccurrence(host, eventId);

    const read = occurrenceEnvelope(
      await readOccurrence(host, eventId, added.id).expect(200),
      'GET /api/events/:eventId/occurrences/:occurrenceId',
    );
    expect(read).toEqual(expect.objectContaining({ id: added.id, liveState: 'NotOpen', endsAt: null }));

    const event = eventDetailEnvelope(
      await request(baseUrl).get(`${EVENTS_PATH}/${eventId}`).set(host.headers).expect(200),
      'GET /api/events/:id',
    );
    expect(event.occurrences[0]).toEqual(expect.objectContaining({ id: added.id, liveState: 'NotOpen', endsAt: null }));
  });

  it('serves a game put on the occurrence with its platform game, game and platform', async () => {
    const host = await actors.user();
    const eventId = await createdEventId(host);
    const occurrence = await addedOccurrence(host, eventId);
    const entry = await arrangeListEntry(db.client, eventId, host.user.id);

    const eventGame = eventGameEnvelope(
      await request(baseUrl)
        .post(`${EVENTS_PATH}/${eventId}/nominations/direct-add`)
        .set(host.headers)
        .send({ ...entry, occurrenceId: occurrence.id })
        .expect(201),
      'POST /api/events/:eventId/nominations/direct-add with an occurrence',
    );
    expect(eventGame.occurrenceId).toBe(occurrence.id);

    // The game and platform as stored, for the ids and title the fixture
    // generated. The platform is the seeded tabletop one.
    const stored = await db.client.platformGame.findUniqueOrThrow({
      where: { id: entry.platformGameId },
      select: { gameId: true, platformId: true, game: { select: { title: true } } },
    });
    // The fixture's game has no subtitle; the card must carry one when it has (#1271).
    await db.client.game.update({ where: { id: stored.gameId }, data: { subtitle: 'The Card Game' } });
    const hostAttendee = await db.client.eventAttendee.findUniqueOrThrow({
      where: { eventId_userId: { eventId, userId: host.user.id } },
      select: { id: true },
    });
    const expectedGames = [
      {
        id: eventGame.id,
        occurrenceId: occurrence.id,
        platformGameId: entry.platformGameId,
        role: ScheduledGameRole.Primary,
        sortOrder: 0,
        notes: null,
        maxPlayTime: null,
        nominationId: null,
        addedById: hostAttendee.id,
        suppliedBy: {
          id: entry.suppliedById,
          attendeeId: hostAttendee.id,
          attendee: expect.objectContaining({ id: hostAttendee.id }),
        },
        platformGame: {
          id: entry.platformGameId,
          game: { id: stored.gameId, title: stored.game.title, subtitle: 'The Card Game', thumbnail: null },
          platform: { id: stored.platformId, name: 'Tabletop', platformType: PlatformType.Tabletop },
        },
      },
    ];

    const read = occurrenceEnvelope(
      await readOccurrence(host, eventId, occurrence.id).expect(200),
      'GET /api/events/:eventId/occurrences/:occurrenceId with a game',
    );
    expect(read.games).toEqual(expectedGames);

    const page = listOccurrencesEnvelope(
      await listOccurrences(host, eventId).expect(200),
      'GET /api/events/:eventId/occurrences with a game',
    );
    expect(page.occurrences.map((listed) => listed.games)).toEqual([expectedGames]);
  });

  it("serves the occurrence's games in the order the host gave them", async () => {
    const host = await actors.user();
    const eventId = await createdEventId(host);
    const occurrence = await addedOccurrence(host, eventId);

    // Added in the reverse of their order, so a read that returns them as
    // they were written comes back wrong.
    const second = await directAddedGameId(host, eventId, occurrence.id, 1);
    const first = await directAddedGameId(host, eventId, occurrence.id, 0);

    const read = occurrenceEnvelope(
      await readOccurrence(host, eventId, occurrence.id).expect(200),
      'GET /api/events/:eventId/occurrences/:occurrenceId with two games',
    );
    expect(read.games.map((game) => game.id)).toEqual([first, second]);

    const page = listOccurrencesEnvelope(
      await listOccurrences(host, eventId).expect(200),
      'GET /api/events/:eventId/occurrences with two games',
    );
    expect(page.occurrences.map((listed) => listed.games.map((game) => game.id))).toEqual([[first, second]]);
  });

  it("breaks a tie in the host's order by the game's id", async () => {
    const host = await actors.user();
    const eventId = await createdEventId(host);
    const occurrence = await addedOccurrence(host, eventId);

    // No game here is given a sort order, so each takes the default and they
    // all tie, as in any lineup the host leaves unnumbered. Ids are random, so
    // games added in turn may already be in id order, and a read returning
    // ties as they were written would pass. Adding stops once one sorts before
    // an earlier one; twelve in id order by chance is 1 in 479,001,600.
    const inIdOrder = (ids: readonly string[]) => ids.every((id, index) => index === 0 || ids[index - 1] < id);
    const addedIds: string[] = [];
    do {
      addedIds.push(await directAddedGameId(host, eventId, occurrence.id));
    } while (inIdOrder(addedIds) && addedIds.length < 12);

    expect(inIdOrder(addedIds)).toBe(false);

    // The ids are lowercase letters and digits of one length, so the
    // database's order and a string sort agree.
    const byId = [...addedIds].sort();

    const read = occurrenceEnvelope(
      await readOccurrence(host, eventId, occurrence.id).expect(200),
      'GET /api/events/:eventId/occurrences/:occurrenceId with tied games',
    );
    expect(read.games.map((game) => game.id)).toEqual(byId);

    const page = listOccurrencesEnvelope(
      await listOccurrences(host, eventId).expect(200),
      'GET /api/events/:eventId/occurrences with tied games',
    );
    expect(page.occurrences.map((listed) => listed.games.map((game) => game.id))).toEqual([byId]);
  });

  it('cancels a confirmed occurrence, then deletes it', async () => {
    const host = await actors.user();
    const eventId = await createdEventId(host);
    const occurrence = await addedOccurrence(host, eventId);

    const cancelled = occurrenceEnvelope(
      await request(baseUrl)
        .post(`${occurrencesPath(eventId)}/${occurrence.id}/cancel`)
        .set(host.headers)
        .expect(201),
      'POST /api/events/:eventId/occurrences/:occurrenceId/cancel',
    );
    expect(cancelled).toEqual(
      expect.objectContaining({ id: occurrence.id, status: OccurrenceStatus.Cancelled, cancelledById: host.user.id }),
    );

    const removed = occurrenceEnvelope(
      await request(baseUrl)
        .delete(`${occurrencesPath(eventId)}/${occurrence.id}`)
        .set(host.headers)
        .expect(200),
      'DELETE /api/events/:eventId/occurrences/:occurrenceId',
    );
    expect(removed.id).toBe(occurrence.id);
    // Checked in the database: a read answering 404 would pass just as well
    // if the read scope left cancelled occurrences out.
    expect(await db.client.eventOccurrence.count({ where: { id: occurrence.id } })).toBe(0);

    // The audit entry is written by a listener after the response, so it is
    // awaited with a deadline rather than read at once (#677).
    const rows = await pollUntil(
      async () => {
        const found = await db.client.auditLog.findMany({
          where: { event: 'event.occurrence.removed', subject: ResourceType.EventOccurrence, subjectId: occurrence.id },
        });

        return found.length > 0 ? found : undefined;
      },
      { description: `the audit entry for the removal of date ${occurrence.id}`, timeoutMs: AUDIT_ROW_LANDS_MS },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toEqual({
      before: expect.objectContaining({ id: occurrence.id, label: 'Saturday', status: OccurrenceStatus.Cancelled }),
      after: null,
    });
  });

  it('refuses removing a Confirmed date 400 until it is cancelled (#677)', async () => {
    const host = await actors.user();
    const eventId = await createdEventId(host);
    const occurrence = await addedOccurrence(host, eventId);
    expect(occurrence.status).toBe(OccurrenceStatus.Confirmed);
    const datePath = `${occurrencesPath(eventId)}/${occurrence.id}`;

    const refused = await request(baseUrl).delete(datePath).set(host.headers).expect(400);
    expect(refused.body.message).toBe('This date is confirmed. Cancel it first, then remove it.');
    expect(await db.client.eventOccurrence.count({ where: { id: occurrence.id } })).toBe(1);

    await request(baseUrl).post(`${datePath}/cancel`).set(host.headers).expect(201);
    await request(baseUrl).delete(datePath).set(host.headers).expect(200);
    expect(await db.client.eventOccurrence.count({ where: { id: occurrence.id } })).toBe(0);
  });

  it("answers 403, not 400, to someone who can't remove a Confirmed date (#677)", async () => {
    const host = await actors.user();
    const stranger = await actors.user();
    const eventId = await createdEventId(host);
    const occurrence = await addedOccurrence(host, eventId);

    await request(baseUrl)
      .delete(`${occurrencesPath(eventId)}/${occurrence.id}`)
      .set(stranger.headers)
      .expect(403);
    expect(await db.client.eventOccurrence.count({ where: { id: occurrence.id } })).toBe(1);
  });

  /**
   * A Proposed date that has passed takes no vote and no confirm (#1005).
   *
   * Nothing marked such a date, so a host could confirm one that was over, and
   * a vote on it counted toward a choice nobody could still make. Edit and
   * remove stay open, so moving the date later reopens it; decline stays open
   * so a host can clear it away.
   */
  describe('a passed Proposed date (#1005)', () => {
    const addDate = async (
      actor: AuthenticatedActor,
      eventId: string,
      dates: { endDate?: string; startDate: string },
    ) =>
      occurrenceEnvelope(
        await request(baseUrl).post(occurrencesPath(eventId)).set(actor.headers).send(dates).expect(201),
        'POST /api/events/:eventId/occurrences',
      ).id;

    const vote = (actor: AuthenticatedActor, eventId: string, occurrenceId: string) =>
      request(baseUrl)
        .post(`${occurrencesPath(eventId)}/${occurrenceId}/availability`)
        .set(actor.headers)
        .send({ response: AvailabilityResponse.Available });

    const change = (actor: AuthenticatedActor, eventId: string, occurrenceId: string, action: 'confirm' | 'decline') =>
      request(baseUrl)
        .post(`${occurrencesPath(eventId)}/${occurrenceId}/${action}`)
        .set(actor.headers);

    const arrange = async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host, { schedulingMode: EventSchedulingMode.Poll });
      const passedId = await addDate(host, eventId, { startDate: hoursFromNow(-3), endDate: hoursFromNow(-1) });
      const aheadId = await addDate(host, eventId, { startDate: hoursFromNow(24) });

      return { host, eventId, passedId, aheadId };
    };

    const statusOf = async (id: string) =>
      (await db.client.eventOccurrence.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

    it('refuses a vote on it with its own code, and records none', async () => {
      const { host, eventId, passedId, aheadId } = await arrange();

      const refused = await vote(host, eventId, passedId).expect(400);

      expect(refused.body.code).toBe('OCCURRENCE_DATE_PASSED');
      expect(await db.client.eventAvailabilityVote.count({ where: { occurrenceId: passedId } })).toBe(0);
      // The same vote on the date ahead is taken.
      await vote(host, eventId, aheadId).expect(201);
    });

    it('refuses to confirm it with its own code, and leaves it Proposed', async () => {
      const { host, eventId, passedId } = await arrange();

      const refused = await change(host, eventId, passedId, 'confirm').expect(400);

      expect(refused.body.code).toBe('OCCURRENCE_DATE_PASSED');
      expect(await statusOf(passedId)).toBe(OccurrenceStatus.Proposed);
    });

    it('takes a vote and a confirm once the host moves it to a later time', async () => {
      const { host, eventId, passedId } = await arrange();

      await request(baseUrl)
        .patch(`${occurrencesPath(eventId)}/${passedId}`)
        .set(host.headers)
        .send({ startDate: hoursFromNow(48), endDate: hoursFromNow(50) })
        .expect(200);

      await vote(host, eventId, passedId).expect(201);
      await change(host, eventId, passedId, 'confirm').expect(201);
      expect(await statusOf(passedId)).toBe(OccurrenceStatus.Confirmed);
    });

    it('can still be declined', async () => {
      const { host, eventId, passedId } = await arrange();

      await change(host, eventId, passedId, 'decline').expect(201);

      expect(await statusOf(passedId)).toBe(OccurrenceStatus.Declined);
    });

    it('can still be removed', async () => {
      const { host, eventId, passedId } = await arrange();

      await request(baseUrl)
        .delete(`${occurrencesPath(eventId)}/${passedId}`)
        .set(host.headers)
        .expect(200);

      expect(await db.client.eventOccurrence.count({ where: { id: passedId } })).toBe(0);
    });
  });

  /**
   * A date removed while a nomination of a game for it is approved (#551).
   *
   * Removing a date clears it from the nominations that name it while holding
   * the date's row, and approving a nomination adds its game to that date's
   * lineup, which waits on the same row. With only the nomination locked,
   * each could wait on the other until Postgres broke the deadlock and one
   * answered 409. Both lock the event's dates first, so whichever comes second
   * waits for the first.
   *
   * The barrier holds one row so the first request queues inside its
   * transaction, then the second is fired and seen queued on the event's row.
   */
  describe('removed while a nomination of a game for it is approved', () => {
    /** Generous for the reason `household-write-tombstone.spec.ts` gives: a cold request clears several guards first. */
    const REQUEST_REACHES_LOCK_MS = 20_000;

    /** The barrier's own backends, which are never the request under test. */
    const barrierPids = (barrier: Barrier): number[] => [barrier.waiter.pid, barrier.observer.pid];

    /**
     * Fires a request that is expected to block, and keeps hold of it
     * safely. Same shape as the helper in `household-write-tombstone.spec.ts`.
     */
    const fire = (send: () => request.Test) => {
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

    /** An event whose host approves each game nominated, with a date, and the host's nomination of a game for it. */
    const arrange = async () => {
      const host = await actors.user();
      // A Poll event's date is Proposed, so the removal under test may go
      // ahead; a Confirmed date is cancelled first (#677).
      const eventId = await createdEventId(host, {
        schedulingMode: EventSchedulingMode.Poll,
        policy: { gameAdditionMode: GameAdditionMode.HostApproval },
      });
      const { id: occurrenceId } = await addedOccurrence(host, eventId);
      const entry = await arrangeListEntry(db.client, eventId, host.user.id);
      const nomination = nominationEnvelope(
        await request(baseUrl)
          .post(`${EVENTS_PATH}/${eventId}/nominations`)
          .set(host.headers)
          .send({ platformGameId: entry.platformGameId, suppliedFromId: entry.suppliedById, occurrenceId })
          .expect(201),
        'POST /api/events/:eventId/nominations',
      );
      expect(nomination.status).toBe(NominationStatus.AwaitingApproval);

      return { host, eventId, occurrenceId, nominationId: nomination.id };
    };

    const approve = (actor: AuthenticatedActor, eventId: string, nominationId: string) =>
      request(baseUrl).post(`${EVENTS_PATH}/${eventId}/nominations/${nominationId}/approve`).set(actor.headers);

    const removeDate = (actor: AuthenticatedActor, eventId: string, occurrenceId: string) =>
      request(baseUrl)
        .delete(`${occurrencesPath(eventId)}/${occurrenceId}`)
        .set(actor.headers);

    it("the approval waits for the removal, then adds the game to the event's own lineup", async () => {
      const { host, eventId, occurrenceId, nominationId } = await arrange();

      const { removed, approved } = await withBarrier(async (barrier) => {
        const { holder } = barrier;

        await holder.begin();
        await expect(
          holder.query('SELECT id FROM event_occurrences WHERE id = $1 FOR NO KEY UPDATE', [occurrenceId]),
        ).resolves.toHaveLength(1);

        // Deliberately not awaited: it is supposed to be stuck.
        const removal = fire(() => removeDate(host, eventId, occurrenceId));

        const removing = await expectLockWaiter(barrier, {
          heldBy: holder.pid,
          description: 'the removal of the date',
          timeoutMs: REQUEST_REACHES_LOCK_MS,
          exclude: barrierPids(barrier),
          settledEarly: removal.settledEarly,
        });
        expect(removing.query).toMatch(/DELETE[\s\S]*event_occurrences/);

        const approval = fire(() => approve(host, eventId, nominationId));

        // Queued on the event's row behind the removal, which is queued behind
        // the barrier.
        const queued = await expectBackendsQueuedBehind(barrier, {
          heldBy: holder.pid,
          count: 2,
          description: 'the removal, and the approval behind it',
        });
        expect(queued.map(({ query }) => query)).toContainEqual(
          expect.stringMatching(/FROM events WHERE id = \$1 FOR SHARE/),
        );

        // Released before anything else is asked of the database: both
        // requests are inside interactive transactions on the default 5s
        // budget, and an expired budget surfaces as a 500.
        await holder.rollback();

        return { removed: await removal.settled, approved: await approval.settled };
      });

      expect(removed.status).toBe(200);
      expect(approved.status).toBe(201);
      expect(nominationEnvelope(approved, 'POST /api/events/:eventId/nominations/:nominationId/approve')).toMatchObject(
        { status: NominationStatus.Approved, occurrenceId: null },
      );
      expect(
        await db.client.eventGame.findMany({ where: { nominationId }, select: { eventId: true, occurrenceId: true } }),
      ).toEqual([{ eventId, occurrenceId: null }]);
    });

    it('the removal waits for the approval, then takes the game off with the date', async () => {
      const { host, eventId, occurrenceId, nominationId } = await arrange();

      const { removed, approved } = await withBarrier(async (barrier) => {
        const { holder } = barrier;

        await holder.begin();
        await expect(
          holder.query('SELECT id FROM event_game_nominations WHERE id = $1 FOR UPDATE', [nominationId]),
        ).resolves.toHaveLength(1);

        // Deliberately not awaited: it is supposed to be stuck.
        const approval = fire(() => approve(host, eventId, nominationId));

        const approving = await expectLockWaiter(barrier, {
          heldBy: holder.pid,
          description: 'the approval of the nomination',
          timeoutMs: REQUEST_REACHES_LOCK_MS,
          exclude: barrierPids(barrier),
          settledEarly: approval.settledEarly,
        });
        expect(approving.query).toMatch(/FROM event_game_nominations WHERE id = \$1 FOR UPDATE/);

        const removal = fire(() => removeDate(host, eventId, occurrenceId));

        // Queued on the event's row behind the approval, which is queued
        // behind the barrier.
        const queued = await expectBackendsQueuedBehind(barrier, {
          heldBy: holder.pid,
          count: 2,
          description: 'the approval, and the removal behind it',
        });
        expect(queued.map(({ query }) => query)).toContainEqual(
          expect.stringMatching(/FROM events WHERE id = \$1 FOR NO KEY UPDATE/),
        );

        // Released promptly, for the reason the test above gives.
        await holder.rollback();

        return { removed: await removal.settled, approved: await approval.settled };
      });

      expect(removed.status).toBe(200);
      expect(approved.status).toBe(201);
      expect(nominationEnvelope(approved, 'POST /api/events/:eventId/nominations/:nominationId/approve')).toMatchObject(
        { status: NominationStatus.Approved, occurrenceId },
      );
      // The date's lineup went with it, and the nomination is the event's now.
      expect(await db.client.eventGame.count({ where: { nominationId } })).toBe(0);
      expect(
        await db.client.eventGameNomination.findUniqueOrThrow({
          where: { id: nominationId },
          select: { status: true, occurrenceId: true },
        }),
      ).toEqual({ status: NominationStatus.Approved, occurrenceId: null });
    });
  });
});
