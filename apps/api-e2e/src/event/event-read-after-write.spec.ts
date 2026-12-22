import { ResourceType } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { inviteAndAccept } from './event-join';
import { createEventClient, EVENTS_PATH } from './event-request';
import { eventDetailEnvelope, eventEnvelope, eventReplayEnvelope, listEventsEnvelope } from './event-wire';

/**
 * Event reads that follow a write to what they read, and must reflect it
 * (#530).
 *
 * The api response-caches a GET only when its route opts in, per caller, for
 * `CACHE_TTL`. Until #530 every GET was cached unless its route opted out, and
 * the event routes never did. A cached read repeats the body it returned
 * before the write, and the removal case is worse than stale: the list's
 * guard checks the type alone, and the row scoping that leaves the event out
 * lives in the service, which a cache hit never reaches.
 *
 * So each case reads FIRST, priming whatever cache is in front of the route,
 * and only then writes. Without that first read, both would pass with the
 * event routes cached.
 */
describe('event reads after a write', () => {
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

  const { createdEventId, createEvent } = createEventClient(baseUrl);

  const readEvent = (actor: AuthenticatedActor, eventId: string) =>
    request(baseUrl).get(`${EVENTS_PATH}/${eventId}`).set(actor.headers);

  const listedIds = async (actor: AuthenticatedActor, description: string) =>
    listEventsEnvelope(await request(baseUrl).get(EVENTS_PATH).set(actor.headers).expect(200), description).events.map(
      (event) => event.id,
    );

  it('drops an event from the list of an attendee the host has just removed', async () => {
    const host = await actors.user();
    const invitee = await actors.user();
    const eventId = await createdEventId(host);

    const { attendeeId } = await inviteAndAccept(baseUrl, host, invitee, eventId);

    await expect(listedIds(invitee, 'GET /api/events before the removal')).resolves.toEqual([eventId]);

    await request(baseUrl).delete(`${EVENTS_PATH}/${eventId}/attendees/${attendeeId}`).set(host.headers).expect(200);

    await expect(listedIds(invitee, 'GET /api/events after the removal')).resolves.toEqual([]);
  });

  it('reads back an edit its caller has just made', async () => {
    const host = await actors.user();
    const eventId = await createdEventId(host, { title: 'Before the edit' });

    const before = eventEnvelope(await readEvent(host, eventId).expect(200), 'GET /api/events/:id before the edit');
    expect(before.title).toBe('Before the edit');

    await request(baseUrl)
      .patch(`${EVENTS_PATH}/${eventId}`)
      .set(host.headers)
      .send({ title: 'After the edit' })
      .expect(200);

    const after = eventEnvelope(await readEvent(host, eventId).expect(200), 'GET /api/events/:id after the edit');
    expect(after.title).toBe('After the edit');
  });
  /**
   * #1026. The create answers with its parts read under their own ceilings, as
   * `GET /events/:id` reads them. The request's abilities were built before the
   * host role existed, and outside a household that role is the creator's only
   * read on the parts, so the answer is read after the creator's graph is
   * evicted and the abilities built again, as the replay reads it.
   */
  describe("the create's answer (#1026)", () => {
    const soon = () => ({ occurrences: [{ startDate: new Date(Date.now() + 2 * 3_600_000).toISOString() }] });

    it('serves the creator its policy, its dates and their own host row', async () => {
      const host = await actors.user();

      const event = eventReplayEnvelope(await createEvent(host, soon()).expect(201), 'POST /api/events');

      expect(event.policy).toEqual(expect.objectContaining({ eventId: event.id, allowedPlatformTypes: [] }));
      expect(event.occurrences).toHaveLength(1);
      expect(event.attendees.map(({ userId }) => userId)).toEqual([host.user.id]);
    });

    it('serves a key that may create events but not read their parts none of them', async () => {
      const owner = await actors.user();
      const key = await mintApiKey(baseUrl, db.client, owner, {
        // The only slug it holds: a key scope renders only where its owner
        // holds the permission (#266), and a new user hosts nothing yet.
        slugs: ['create:event'],
        resourceType: ResourceType.Event,
      });

      const event = eventReplayEnvelope(
        await request(baseUrl)
          .post(EVENTS_PATH)
          .set(key.headers)
          .send({ title: 'e2e key event', ...soon() })
          .expect(201),
        'POST /api/events as a key',
      );

      expect(event.policy).toBeNull();
      expect(event.occurrences).toEqual([]);
      expect(event.attendees).toEqual([]);

      // The control: the owner's session reads the policy and the dates.
      const detail = eventDetailEnvelope(await readEvent(owner, event.id).expect(200), 'GET /api/events/:id');
      expect(detail.policy).not.toBeNull();
      expect(detail.occurrences).toHaveLength(1);
    });
  });
});
