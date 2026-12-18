import type { Prisma, WebhookSubscriptionEventType } from '@bge/database';
import { Action, ResourceType, WebhookSubscriptionStatus } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import type { ApikeyWithScopes, AppAbility, UserWithRoles } from '@bge/permissions';
import { AbilityFactory, PermissionsService } from '@bge/permissions';
import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import { WebhookEventRegistry, WebhookEventType, WebhookVisibilityService } from '@bge/webhooks';
import { createPrismaAbility } from '@casl/prisma';
import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Http } from '@status/codes';
import type { DeliveryScope } from './webhook-delivery-judge';
import { deliveryStopRefusal, WebhookDeliveryJudge } from './webhook-delivery-judge';

type WebhookWithEvents = Prisma.WebhookSubscriptionGetPayload<{ include: { eventTypes: true } }>;

const OWNER_ID = 'user-1';

function eventTypeRow(eventType: WebhookEventType, subscriptionId = 'sub-1'): WebhookSubscriptionEventType {
  return { id: `et-${eventType}`, subscriptionId, eventType, createdAt: new Date('2026-01-01') };
}

function row(overrides: Partial<WebhookWithEvents> = {}): WebhookWithEvents {
  return {
    id: 'sub-1',
    url: 'https://hooks.example.com/bge',
    resourceType: ResourceType.Event,
    resourceId: null,
    householdId: null,
    secret: 'enc(whsec_default)',
    status: WebhookSubscriptionStatus.Active,
    consecutiveFailures: 0,
    lastDeliveryAt: null,
    disabledAt: null,
    deletedAt: null,
    createdById: OWNER_ID,
    apiKeyId: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    eventTypes: [eventTypeRow(WebhookEventType.EventCreated)],
    ...overrides,
  };
}

const permissionFor = ([action, subject]: [Action, ResourceType]) => ({
  id: `perm-${action}-${subject}`,
  action,
  subject,
  inverted: false,
  conditions: null,
  fields: [],
});

/** The owner's graph, holding what `slugs` name through a server role. */
const ownerHolding = (slugs: [Action, ResourceType][]) =>
  ({
    id: OWNER_ID,
    roles: [{ role: { name: 'User', permissions: slugs.map((slug) => ({ permission: permissionFor(slug) })) } }],
    householdMember: [],
    eventsAttended: [],
    permissions: [],
  }) as unknown as UserWithRoles;

/** A usable key reaching only what `slugs` name, as the key read returns it. */
const keyReaching = (id: string, slugs: [Action, ResourceType][], referenceId = OWNER_ID) =>
  ({
    id,
    referenceId,
    scopes: slugs.map((slug) => {
      const permission = permissionFor(slug);

      return { permissionId: permission.id, resourceId: null, permission };
    }),
  }) as unknown as ApikeyWithScopes;

describe('WebhookDeliveryJudge (#727)', () => {
  let judge: WebhookDeliveryJudge;
  let registry: WebhookEventRegistry;
  let factory: AbilityFactory;
  let db: MockDatabaseService;
  let visibility: jest.Mocked<Pick<WebhookVisibilityService, 'isVisibleTo'>>;
  let permissions: jest.Mocked<
    Pick<PermissionsService, 'loadApiKeyScopeGraphs' | 'getUserRoleGraph' | 'loadUserRoleGraphs'>
  >;

  const readsEvents = createPrismaAbility([
    { action: Action.read, subject: ResourceType.Event },
    { action: Action.read, subject: ResourceType.Household },
  ]) as AppAbility;

  const eventScope = (overrides: Partial<DeliveryScope> = {}): DeliveryScope => ({
    eventTypes: [WebhookEventType.EventCreated],
    resourceType: ResourceType.Event,
    resourceId: null,
    householdId: null,
    ...overrides,
  });

  beforeEach(async () => {
    visibility = { isVisibleTo: jest.fn().mockResolvedValue(true) };
    permissions = {
      loadApiKeyScopeGraphs: jest.fn().mockResolvedValue(new Map()),
      getUserRoleGraph: jest.fn().mockResolvedValue(ownerHolding([[Action.read, ResourceType.Event]])),
      loadUserRoleGraphs: jest.fn().mockResolvedValue(
        new Map([
          [
            OWNER_ID,
            ownerHolding([
              [Action.read, ResourceType.Event],
              [Action.read, ResourceType.Household],
            ]),
          ],
        ]),
      ),
    };

    const { module, db: mockDb } = await createTestingModuleWithDb({
      providers: [
        WebhookDeliveryJudge,
        WebhookEventRegistry,
        AbilityFactory,
        { provide: WebhookVisibilityService, useValue: visibility },
        { provide: PermissionsService, useValue: permissions },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue('development-secret') } },
      ],
    });

    judge = module.get(WebhookDeliveryJudge);
    registry = module.get(WebhookEventRegistry);
    factory = module.get(AbilityFactory);
    db = mockDb;
    db.household.count.mockResolvedValue(1);
    db.household.findMany.mockResolvedValue([{ id: 'hh-1' }] as never);

    // Every registered descriptor requires `read`; `EventUpdated` stands in
    // for a stricter type by requiring `update`.
    const descriptorOf = registry.get.bind(registry);
    jest.spyOn(registry, 'get').mockImplementation((type) => {
      const descriptor = descriptorOf(type);

      return descriptor && type === WebhookEventType.EventUpdated
        ? { ...descriptor, requiredAction: Action.update }
        : descriptor;
    });
  });

  afterEach(() => jest.clearAllMocks());

  describe('stopsFor', () => {
    it('finds nothing in the way when every check passes', async () => {
      await expect(
        judge.stopsFor(eventScope({ householdId: 'hh-1', resourceId: 'event-1' }), [readsEvents]),
      ).resolves.toEqual([]);
    });

    it('names only the event type the owner lost', async () => {
      const stops = await judge.stopsFor(
        eventScope({ eventTypes: [WebhookEventType.EventCreated, WebhookEventType.EventUpdated] }),
        [readsEvents],
      );

      expect(stops).toEqual([
        {
          code: 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN',
          eventType: WebhookEventType.EventUpdated,
          message: t('errors.webhook_subscription.forbidden_subject_access', {
            action: Action.update,
            subject: ResourceType.Event,
          }),
        },
      ]);
    });

    it('names a household the owner can no longer see', async () => {
      db.household.count.mockResolvedValue(0);

      await expect(judge.stopsFor(eventScope({ householdId: 'hh-1' }), [readsEvents])).resolves.toEqual([
        {
          code: 'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN',
          message: t('errors.webhook_subscription.forbidden_household', { householdId: 'hh-1' }),
        },
      ]);
    });

    it('names a record the owner can no longer see', async () => {
      visibility.isVisibleTo.mockResolvedValue(false);

      await expect(judge.stopsFor(eventScope({ resourceId: 'event-1' }), [readsEvents])).resolves.toEqual([
        {
          code: 'WEBHOOK_SUBSCRIPTION_INSTANCE_FORBIDDEN',
          message: t('errors.webhook_subscription.forbidden_instance', {
            resourceType: ResourceType.Event,
            resourceId: 'event-1',
          }),
        },
      ]);
    });

    it('names a stored type the registry no longer knows, rather than failing the read', async () => {
      // A type dropped from the registry while rows still hold it.
      const retired = 'event.retired' as WebhookEventType;

      const stops = await judge.stopsFor(
        eventScope({ eventTypes: [retired, WebhookEventType.EventCreated], resourceId: 'e-1' }),
        [readsEvents],
      );

      expect(stops).toEqual([
        {
          code: 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_RETIRED',
          eventType: retired,
          message: t('errors.webhook_subscription.event_type_retired', { type: retired }),
        },
      ]);
      // The record is still checked for the type that is left.
      expect(visibility.isVisibleTo).toHaveBeenCalledTimes(1);
    });

    it('checks the record only for the actions of types it has not already named', async () => {
      await judge.stopsFor(
        eventScope({ eventTypes: [WebhookEventType.EventCreated, WebhookEventType.EventUpdated], resourceId: 'e-1' }),
        [readsEvents],
      );

      expect(visibility.isVisibleTo).toHaveBeenCalledTimes(1);
      expect(visibility.isVisibleTo).toHaveBeenCalledWith(ResourceType.Event, 'e-1', [readsEvents], {
        action: Action.read,
      });
    });
  });

  describe('stopsForRows', () => {
    it('judges a row by its owner’s graph, as dispatch does', async () => {
      const stops = await judge.stopsForRows([
        row({ eventTypes: [eventTypeRow(WebhookEventType.EventCreated), eventTypeRow(WebhookEventType.EventUpdated)] }),
      ]);

      expect(permissions.loadUserRoleGraphs).toHaveBeenCalledWith([OWNER_ID]);
      expect(stops.get('sub-1')).toEqual([
        expect.objectContaining({
          code: 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN',
          eventType: WebhookEventType.EventUpdated,
        }),
      ]);
    });

    it('judges a Disabled row too, so its owner knows whether reactivating it would work', async () => {
      db.household.findMany.mockResolvedValue([]);

      const stops = await judge.stopsForRows([
        row({ status: WebhookSubscriptionStatus.Disabled, householdId: 'hh-1' }),
      ]);

      expect(stops.get('sub-1')).toEqual([
        expect.objectContaining({ code: 'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN' }),
      ]);
    });

    it('stops judging a row whose key is gone, since nothing is left to judge it by', async () => {
      const stops = await judge.stopsForRows([row({ apiKeyId: 'key-gone', householdId: 'hh-1', resourceId: 'e-1' })]);

      expect(stops.get('sub-1')).toEqual([
        {
          code: 'WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE',
          message: t('errors.webhook_subscription.api_key_unusable'),
        },
      ]);
      expect(visibility.isVisibleTo).not.toHaveBeenCalled();
      expect(db.household.findMany).not.toHaveBeenCalled();
    });

    it('refuses a key that is not the owner’s own, as dispatch does', async () => {
      permissions.loadApiKeyScopeGraphs.mockResolvedValue(
        new Map([['key-1', keyReaching('key-1', [[Action.read, ResourceType.Event]], 'someone-else')]]),
      );

      const stops = await judge.stopsForRows([row({ apiKeyId: 'key-1' })]);

      expect(stops.get('sub-1')).toEqual([expect.objectContaining({ code: 'WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE' })]);
    });

    it('judges a key-made row by its recorded key, whoever reads it', async () => {
      // The key reaches events but not households, so the household check is
      // refused through the key even though the owner can see the household.
      permissions.loadApiKeyScopeGraphs.mockResolvedValue(
        new Map([['key-1', keyReaching('key-1', [[Action.read, ResourceType.Event]])]]),
      );
      const built = jest.spyOn(factory, 'createForApiKeyActor');
      db.household.findMany.mockImplementation((async (args: Prisma.HouseholdFindManyArgs) =>
        (args.where?.AND as unknown[]).length === 2 ? [] : [{ id: 'hh-1' }]) as never);

      const stops = await judge.stopsForRows([row({ apiKeyId: 'key-1', householdId: 'hh-1' })]);

      expect(built).toHaveBeenCalledWith(
        expect.objectContaining({ id: OWNER_ID }),
        expect.objectContaining({ id: 'key-1' }),
        expect.anything(),
      );
      expect(stops.get('sub-1')).toEqual([
        expect.objectContaining({ code: 'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN' }),
      ]);
    });

    it('reads every key in one batch and every household once per key', async () => {
      permissions.loadApiKeyScopeGraphs.mockResolvedValue(
        new Map([['key-1', keyReaching('key-1', [[Action.read, ResourceType.Event]])]]),
      );

      await judge.stopsForRows([
        row({ id: 'a', apiKeyId: 'key-1', householdId: 'hh-1' }),
        row({ id: 'b', apiKeyId: 'key-1', householdId: 'hh-2' }),
        row({ id: 'c', householdId: 'hh-1' }),
        row({ id: 'd' }),
      ]);

      expect(permissions.loadApiKeyScopeGraphs).toHaveBeenCalledTimes(1);
      expect(permissions.loadApiKeyScopeGraphs).toHaveBeenCalledWith(['key-1']);
      // One read for the key's rows, one for the session's.
      expect(db.household.findMany).toHaveBeenCalledTimes(2);
    });

    it('checks a record once for every row that shares it and its abilities', async () => {
      await judge.stopsForRows([
        row({ id: 'a', resourceId: 'event-1' }),
        row({ id: 'b', resourceId: 'event-1' }),
        row({ id: 'c', resourceId: 'event-2' }),
      ]);

      expect(visibility.isVisibleTo).toHaveBeenCalledTimes(2);
    });

    it('reads no key and no household when no row needs one', async () => {
      await judge.stopsForRows([row()]);

      expect(permissions.loadApiKeyScopeGraphs).not.toHaveBeenCalled();
      expect(db.household.findMany).not.toHaveBeenCalled();
    });

    it('answers an empty read without reading anything', async () => {
      await expect(judge.stopsForRows([])).resolves.toEqual(new Map());
      expect(permissions.loadUserRoleGraphs).not.toHaveBeenCalled();
    });

    it('refuses the read with a 403, not a 500, when a ban lands on its owner mid-request', async () => {
      permissions.loadUserRoleGraphs.mockResolvedValue(new Map());

      await expect(judge.stopsForRows([row()])).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('deliveryStopRefusal', () => {
    it('refuses a lost key with 409 and the rest with 403, each with its code', () => {
      const keyRefusal = deliveryStopRefusal({
        code: 'WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE',
        message: t('errors.webhook_subscription.api_key_unusable'),
      });
      const typeRefusal = deliveryStopRefusal({
        code: 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN',
        eventType: WebhookEventType.EventUpdated,
        message: t('errors.webhook_subscription.forbidden_subject_access', {
          action: Action.update,
          subject: ResourceType.Event,
        }),
      });

      expect(keyRefusal).toBeInstanceOf(CodedHttpException);
      expect(keyRefusal.getStatus()).toBe(Http.Conflict);
      expect(keyRefusal.code).toBe('WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE');
      expect(typeRefusal.getStatus()).toBe(Http.Forbidden);
      expect(typeRefusal.getResponse()).toEqual(
        expect.objectContaining({
          code: 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN',
          eventType: WebhookEventType.EventUpdated,
        }),
      );
    });

    it('refuses a retired event type with 409, a fault in the stored row rather than in the creator’s authority', () => {
      const retired = 'event.retired' as WebhookEventType;
      const refusal = deliveryStopRefusal({
        code: 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_RETIRED',
        eventType: retired,
        message: t('errors.webhook_subscription.event_type_retired', { type: retired }),
      });

      expect(refusal.getStatus()).toBe(Http.Conflict);
      expect(refusal.getResponse()).toEqual(
        expect.objectContaining({ code: 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_RETIRED', eventType: retired }),
      );
    });
  });
});
