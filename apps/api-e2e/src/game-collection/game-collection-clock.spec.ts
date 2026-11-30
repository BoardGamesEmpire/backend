import { GameMedium, GameRemovalReason } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { arrangePlatformGame } from '../list/list-fixtures';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { copyEnvelope, readCollectionEnvelope } from './game-collection-wire';

/**
 * Each collection entry's stamps strictly increase, over the real routes
 * and a real database (#1592).
 *
 * A write stamps the entry with the later of the clock and the entry's
 * `lastUpdated` plus a millisecond, read under the entry's lock. The cases
 * put `lastUpdated` an hour ahead of the clock, so no write can pass it by
 * luck of timing: only the step stamps after it. That also stands in for two
 * writes that read the same millisecond, which this suite can't arrange
 * reliably over HTTP. A stamp ahead of the clock only orders the writes: what
 * they date is still dated by the clock.
 */
describe('the stamps of a collection entry (#1592)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const COLLECTIONS_PATH = '/api/game-collections';
  const AN_HOUR_MS = 60 * 60 * 1000;
  const A_MONTH_MS = 30 * 24 * AN_HOUR_MS;

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const entryPath = (entryId: string) => `${COLLECTIONS_PATH}/${entryId}`;
  const copiesPath = (entryId: string) => `${entryPath(entryId)}/copies`;

  /** An entry of `owner`'s, added through the route, with the platform game it was added for. */
  const addedEntry = async (owner: SessionActor) => {
    const { platformGameId } = await arrangePlatformGame(db.client);
    const { collection } = readCollectionEnvelope(
      await request(baseUrl)
        .post(COLLECTIONS_PATH)
        .set(owner.headers)
        .send({ platformGameId, medium: GameMedium.Physical })
        .expect(201),
      "POST /api/game-collections as the entry's owner",
    );

    return { entryId: collection.id, platformGameId };
  };

  /** Puts the entry's last stamp `aheadMs` ahead of the clock, and answers it. */
  const stampedAhead = async (entryId: string, aheadMs: number) => {
    const lastUpdated = new Date(Date.now() + aheadMs);
    await db.client.gameCollection.update({ where: { id: entryId }, data: { lastUpdated } });

    return lastUpdated;
  };

  const lastUpdatedOf = async (entryId: string) => {
    const { lastUpdated } = await db.client.gameCollection.findUniqueOrThrow({
      where: { id: entryId },
      select: { lastUpdated: true },
    });
    if (lastUpdated === null) {
      throw new Error(`entry ${entryId} has no lastUpdated`);
    }

    return lastUpdated;
  };

  const addCopy = async (owner: SessionActor, entryId: string) =>
    copyEnvelope(
      await request(baseUrl).post(copiesPath(entryId)).set(owner.headers).send({}).expect(201),
      "POST /api/game-collections/:id/copies as the entry's owner",
    );

  // The step needs each raw read of `last_updated` to come back as a `Date`, so
  // every way to the entry's lock is driven: the PATCH, the copy add and the
  // entry add.
  it("a write is stamped after the entry's last one, even when that is ahead of the clock (#1592)", async () => {
    const owner = await actors.user();
    const { entryId, platformGameId } = await addedEntry(owner);
    const ahead = await stampedAhead(entryId, AN_HOUR_MS);

    await request(baseUrl).patch(entryPath(entryId)).set(owner.headers).send({ favorite: true }).expect(200);
    const afterPatch = await lastUpdatedOf(entryId);
    expect(afterPatch.getTime()).toBe(ahead.getTime() + 1);

    await addCopy(owner, entryId);
    const afterCopy = await lastUpdatedOf(entryId);
    expect(afterCopy.getTime()).toBeGreaterThan(afterPatch.getTime());

    await request(baseUrl)
      .post(COLLECTIONS_PATH)
      .set(owner.headers)
      .send({ platformGameId, medium: GameMedium.Physical })
      .expect(201);
    expect((await lastUpdatedOf(entryId)).getTime()).toBeGreaterThan(afterCopy.getTime());
  });

  it("a copy removed before the entry, with the entry's last stamp ahead of the clock, keeps its own reason (#1592)", async () => {
    const owner = await actors.user();
    const { entryId } = await addedEntry(owner);
    const second = await addCopy(owner, entryId);
    const [first] = await db.client.collectionCopy.findMany({
      where: { entryId, id: { not: second.id } },
      select: { id: true },
    });
    if (first === undefined) {
      throw new Error('the add of the entry made no copy');
    }

    const ahead = await stampedAhead(entryId, AN_HOUR_MS);

    await request(baseUrl)
      .delete(`${copiesPath(entryId)}/${first.id}`)
      .query({ reason: GameRemovalReason.Sold })
      .set(owner.headers)
      .expect(200);
    await request(baseUrl)
      .delete(entryPath(entryId))
      .query({ reason: GameRemovalReason.Traded })
      .set(owner.headers)
      .expect(200);

    const entry = await db.client.gameCollection.findUniqueOrThrow({
      where: { id: entryId },
      select: { deletedAt: true, deleteReason: true },
    });
    const copies = await db.client.collectionCopy.findMany({
      where: { entryId },
      select: { id: true, removedAt: true, removeReason: true },
    });
    const copy = (id: string) => copies.find((held) => held.id === id);

    // Each removal steps once past the entry's last stamp, so no two share one.
    const afterCopy = new Date(ahead.getTime() + 1);
    const afterEntry = new Date(ahead.getTime() + 2);
    expect(copy(first.id)).toMatchObject({ removedAt: afterCopy, removeReason: GameRemovalReason.Sold });
    expect(copy(second.id)).toMatchObject({ removedAt: afterEntry, removeReason: GameRemovalReason.Traded });
    expect(entry).toEqual({ deletedAt: afterEntry, deleteReason: GameRemovalReason.Traded });

    // A correction of the first copy's reason is its own: it was not removed
    // with the entry, so the entry keeps the reason it was removed for.
    await request(baseUrl)
      .patch(`${copiesPath(entryId)}/${first.id}`)
      .set(owner.headers)
      .send({ removeReason: GameRemovalReason.Gifted })
      .expect(200);

    expect(
      await db.client.collectionCopy.findUniqueOrThrow({
        where: { id: first.id },
        select: { removeReason: true },
      }),
    ).toEqual({ removeReason: GameRemovalReason.Gifted });
    expect(
      await db.client.gameCollection.findUniqueOrThrow({
        where: { id: entryId },
        select: { deleteReason: true },
      }),
    ).toEqual({ deleteReason: GameRemovalReason.Traded });
  });

  // The server's clock ran fast when the entry was last written, and was then
  // corrected. The removal is ordered after that write, but happened today.
  it('a removal with no date is dated today, though the entry was last stamped a month ahead (#1592)', async () => {
    const owner = await actors.user();
    const { entryId } = await addedEntry(owner);
    const ahead = await stampedAhead(entryId, A_MONTH_MS);
    const utcDay = () => new Date().toISOString().slice(0, 10);

    const before = utcDay();
    await request(baseUrl).delete(entryPath(entryId)).set(owner.headers).expect(200);
    const after = utcDay();

    const [copy] = await db.client.collectionCopy.findMany({
      where: { entryId },
      select: { removedAt: true, removedOn: true },
    });
    expect(copy?.removedAt).toEqual(new Date(ahead.getTime() + 1));
    // Either side of the request, which may straddle midnight UTC.
    expect([before, after]).toContain(copy?.removedOn?.toISOString().slice(0, 10));
  });
});
