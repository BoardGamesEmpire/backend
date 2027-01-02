import { Reach, ResourceType } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { attachMediaEnvelope } from './media-wire';

/**
 * First attaches of one media object at the same moment, over the real routes
 * (#2135).
 *
 * The first attach of an object creates its presentation `Media` row. It was
 * an `upsert` with nothing to update, which Prisma runs as a read and then an
 * insert, so attaches racing to be first could all find no row, and each one
 * after the first failed on the unique `media_object_id` and made no
 * attachment. Several attaches, each to its own game, widen the window.
 *
 * Rows are inserted directly: an attach never reads the bytes, so none are
 * stored.
 */
describe('concurrent media attach', () => {
  const baseUrl = requireBaseUrl(process.env);
  const RACERS = 6;

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  it('attaches one object to several games at once, all sharing one Media row (#2135)', async () => {
    const user = await actors.user();
    const { id: mediaObjectId } = await db.client.mediaObject.create({
      data: {
        ownerId: user.user.id,
        uploaderId: user.user.id,
        reach: Reach.Private,
        driverSlug: 'e2e',
        driverKey: `e2e/${randomUUID()}`,
        sizeBytes: 1n,
        mimeType: 'image/png',
        checksum: 'e2e',
      },
      select: { id: true },
    });
    const games = await Promise.all(
      Array.from({ length: RACERS }, (_, index) =>
        db.client.game.create({
          data: { title: `e2e attach race ${index}`, reach: Reach.Private, createdById: user.user.id },
          select: { id: true },
        }),
      ),
    );

    const responses = await Promise.all(
      games.map((game) =>
        request(baseUrl)
          .post(`/api/media/${mediaObjectId}/attach`)
          .set(user.headers)
          .send({ subjectType: ResourceType.Game, subjectId: game.id, altText: `A box cover on ${game.id}` }),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual(games.map(() => 201));
    const mediaIds = responses.map(
      (response) => attachMediaEnvelope(response, 'POST /api/media/:id/attach').attachment.mediaId,
    );
    const mediaRows = await db.client.media.findMany({ where: { mediaObjectId }, select: { id: true } });
    expect(mediaRows).toHaveLength(1);
    expect(mediaIds).toEqual(games.map(() => mediaRows[0]?.id));
    await expect(db.client.gameImage.count({ where: { mediaId: mediaRows[0]?.id } })).resolves.toBe(RACERS);
  });
});
