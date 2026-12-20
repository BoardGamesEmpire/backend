import { ResourceType, SystemRole, WebhookSubscriptionStatus } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { WebhookEventType } from '@bge/webhooks';
import request from 'supertest';
import { createMemberClient } from '../household/household-request';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { WebhookSubscriptionWire } from './webhook-wire';
import { listSubscriptionsEnvelope, subscriptionEnvelope } from './webhook-wire';

const SUBSCRIPTIONS_PATH = '/api/webhooks/subscriptions';

/** Never contacted: the API runs no consumer, so nothing here is delivered. */
const RECEIVER_URL = 'https://receiver.e2e.invalid/bge';

/**
 * A webhook subscription whose creator loses the authority to receive stays
 * on, and dispatch delivers nothing to it (#247). Every read says what stops
 * it, worked out on that read, never stored (#727).
 */
describe('a webhook subscription says what stops its delivery (#727)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const { leave } = createMemberClient(baseUrl);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const subscribe = async (actor: AuthenticatedActor, body: Record<string, unknown>): Promise<string> => {
    const response = await request(baseUrl)
      .post(SUBSCRIPTIONS_PATH)
      .set(actor.headers)
      .send({ url: RECEIVER_URL, ...body })
      .expect(201);

    return subscriptionEnvelope(response, `POST ${SUBSCRIPTIONS_PATH}`).id;
  };

  const read = async (actor: AuthenticatedActor, id: string): Promise<WebhookSubscriptionWire> => {
    const response = await request(baseUrl).get(`${SUBSCRIPTIONS_PATH}/${id}`).set(actor.headers).expect(200);

    return subscriptionEnvelope(response, `GET ${SUBSCRIPTIONS_PATH}/${id}`);
  };

  const listed = async (actor: AuthenticatedActor, id: string): Promise<WebhookSubscriptionWire | undefined> => {
    const response = await request(baseUrl).get(SUBSCRIPTIONS_PATH).set(actor.headers).expect(200);

    return listSubscriptionsEnvelope(response, `GET ${SUBSCRIPTIONS_PATH}`).find((entry) => entry.id === id);
  };

  /**
   * A member of someone else's household. Arranged before either makes a
   * request: the fixture writes the roster directly, and a graph a request
   * cached earlier would not see it.
   */
  const memberOfAHousehold = async () => {
    const owner = await actors.user();
    const member = await actors.user();
    const fixture = await actors.householdWithMembers({
      owner,
      members: [{ actor: member, role: SystemRole.HouseholdMember }],
    });

    return { member, householdId: fixture.household.id };
  };

  it('names the household its creator left, and stays on', async () => {
    const { member, householdId } = await memberOfAHousehold();
    const id = await subscribe(member, {
      resourceType: ResourceType.Event,
      householdId,
      eventTypes: [WebhookEventType.EventCreated],
    });

    // The control: while the creator is a member, nothing stands in the way.
    expect((await read(member, id)).deliveryStoppedBy).toEqual([]);

    await leave(member, householdId).expect(200);

    const after = await read(member, id);
    const stoppedBy = [
      {
        code: 'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN',
        message: `You don't have access to household ${householdId}`,
      },
    ];
    expect(after.status).toBe(WebhookSubscriptionStatus.Active);
    expect(after.deliveryStoppedBy).toEqual(stoppedBy);
    expect((await listed(member, id))?.deliveryStoppedBy).toEqual(stoppedBy);
  });

  it('names the one household a subscription is about once its creator leaves it', async () => {
    const { member, householdId } = await memberOfAHousehold();
    const id = await subscribe(member, {
      resourceType: ResourceType.Household,
      resourceId: householdId,
      eventTypes: [WebhookEventType.HouseholdOwnershipTransferred],
    });

    expect((await read(member, id)).deliveryStoppedBy).toEqual([]);

    await leave(member, householdId).expect(200);

    expect((await read(member, id)).deliveryStoppedBy).toEqual([
      {
        code: 'WEBHOOK_SUBSCRIPTION_INSTANCE_FORBIDDEN',
        message: `You don't have access to ${ResourceType.Household} ${householdId}`,
      },
    ]);
  });

  it('refuses to reactivate it with the code the read reported', async () => {
    const { member, householdId } = await memberOfAHousehold();
    const id = await subscribe(member, {
      resourceType: ResourceType.Event,
      householdId,
      eventTypes: [WebhookEventType.EventCreated],
    });
    await request(baseUrl).post(`${SUBSCRIPTIONS_PATH}/${id}/disable`).set(member.headers).expect(201);

    await leave(member, householdId).expect(200);

    // A disabled subscription is judged too, so its owner knows a
    // reactivation would be refused before trying.
    expect((await read(member, id)).deliveryStoppedBy).toEqual([
      expect.objectContaining({ code: 'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN' }),
    ]);

    const refused = await request(baseUrl)
      .post(`${SUBSCRIPTIONS_PATH}/${id}/reactivate`)
      .set(member.headers)
      .expect(403);
    expect(refused.body.code).toBe('WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN');
  });
});
