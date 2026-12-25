import type { WebhookSubscriptionEventType } from '@bge/database';
import { Action, Prisma, QuotaScope, ResourceType, WebhookSubscriptionStatus } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import type { ApikeyWithScopes, AppAbility, UserWithRoles } from '@bge/permissions';
import { AbilityFactory, AbilityService, PermissionsService, ScopeComposer } from '@bge/permissions';
import type { QuotaCheckResult, QuotaSoftOverageEvent } from '@bge/quota';
import { QuotaExceededException, QuotaService } from '@bge/quota';
import { EncryptionService } from '@bge/services';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  createMockAbilityService,
  createTestingModuleWithDb,
  MOCK_RESOURCE_CONDITION,
  rawQueryText,
  unwrapTransaction,
} from '@bge/testing';
import type { CreateWebhookSubscriptionDto, UpdateWebhookSubscriptionDto } from '@bge/webhooks';
import { WebhookEventRegistry, WebhookEventType, WebhookVisibilityService } from '@bge/webhooks';
import { createPrismaAbility } from '@casl/prisma';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Http } from '@status/codes';
import { WebhookDeliveryJudge } from './webhook-delivery-judge';
import { WEBHOOK_SECRET_REDACTED, WebhookSubscriptionService } from './webhook-subscription.service';

type WebhookWithEvents = Prisma.WebhookSubscriptionGetPayload<{ include: { eventTypes: true } }>;

const ACTING_USER_ID = 'user-1';

const UNCONSTRAINED: QuotaCheckResult = {
  allowed: true,
  scope: null,
  currentUsage: null,
  limit: null,
  softOverage: false,
  constraints: [],
  softOverages: [],
};

function makeEventType(overrides: Partial<WebhookSubscriptionEventType> = {}): WebhookSubscriptionEventType {
  return {
    id: 'et-1',
    subscriptionId: 'sub-1',
    eventType: 'event.event.created.v1',
    createdAt: new Date('2026-01-01'),
    ...overrides,
  };
}

function makeWebhookSub(overrides: Partial<WebhookWithEvents> = {}): WebhookWithEvents {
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
    createdById: ACTING_USER_ID,
    apiKeyId: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    eventTypes: [],
    ...overrides,
  };
}

describe('WebhookSubscriptionService', () => {
  let service: WebhookSubscriptionService;
  let registry: WebhookEventRegistry;
  let db: MockDatabaseService;
  let visibility: jest.Mocked<Pick<WebhookVisibilityService, 'isVisibleTo'>>;
  let encryption: jest.Mocked<Pick<EncryptionService, 'encrypt' | 'decrypt'>>;
  let ability: MockAbilityService;
  let permissions: jest.Mocked<
    Pick<PermissionsService, 'loadApiKeyScopeGraphs' | 'getUserRoleGraph' | 'loadUserRoleGraphs'>
  >;
  let judge: WebhookDeliveryJudge;
  let quotas: jest.Mocked<Pick<QuotaService, 'consume' | 'emitSoftOverages'>>;
  let compose: jest.SpyInstance;

  const allowAll = createPrismaAbility([{ action: Action.manage, subject: 'all' }]) as AppAbility;
  const denyAll = createPrismaAbility([]) as AppAbility;

  /**
   * The rule every creator holds, as `manage:webhook_subscription:own`
   * renders: create checks the row it writes against it (#1418).
   */
  const manageOwnSubscriptions = {
    action: Action.manage,
    subject: ResourceType.WebhookSubscription,
    conditions: { createdById: ACTING_USER_ID },
  };

  /**
   * May create a subscription but reads no event, so a create is refused by
   * the event-type check, not by the check on the row it writes (#1418).
   */
  const readsNoEvents = createPrismaAbility([manageOwnSubscriptions]) as AppAbility;

  /**
   * The refusal a write answers with when something would stop the webhook
   * subscription's deliveries: its status and the code the reads report it
   * with (#727).
   */
  const expectRefusal = async (pending: Promise<unknown>, status: number, code: string) => {
    const rejection: unknown = await pending.catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(CodedHttpException);
    expect((rejection as CodedHttpException).getStatus()).toBe(status);
    expect((rejection as CodedHttpException).code).toBe(code);

    return rejection as CodedHttpException;
  };

  /** Sets the abilities the service will read from `getCurrentAbilities()`. */
  const primeAbilities = (...abilities: AppAbility[]) => ability.getCurrentAbilities.mockReturnValue(abilities);

  /** The permission row for `[action, subject]`: the same row in a key's scope and in its owner's graph. */
  const permissionFor = ([action, subject]: [Action, ResourceType]) => ({
    id: `perm-${action}-${subject}`,
    action,
    subject,
    inverted: false,
    conditions: null,
    fields: [],
  });

  /** A usable key of the acting user's, reaching only what `slugs` name, as the key read returns it. */
  const usableKey = (slugs: [Action, ResourceType][], referenceId = ACTING_USER_ID) =>
    ({
      id: 'key-1',
      referenceId,
      scopes: slugs.map((slug) => {
        const permission = permissionFor(slug);

        return { permissionId: permission.id, resourceId: null, permission };
      }),
    }) as unknown as ApikeyWithScopes;

  /**
   * The key creator's graph, holding what `slugs` name through a server role.
   * A key scope renders only where its owner holds it (#266), so the key
   * reaches what its own scopes name, within this.
   */
  const ownerHolding = (slugs: [Action, ResourceType][]) =>
    ({
      id: ACTING_USER_ID,
      roles: [{ role: { name: 'User', permissions: slugs.map((slug) => ({ permission: permissionFor(slug) })) } }],
      householdMember: [],
      eventsAttended: [],
      permissions: [],
    }) as unknown as UserWithRoles;

  beforeEach(async () => {
    visibility = { isVisibleTo: jest.fn().mockResolvedValue(true) };
    // Deterministic, reversible stand-in so we can assert "ciphertext stored,
    // plaintext revealed" without real crypto.
    encryption = {
      encrypt: jest.fn((plain: string) => `enc(${plain})`),
      decrypt: jest.fn((cipher: string) => cipher.replace(/^enc\(|\)$/g, '')),
    };
    // Acting user + abilities now come from CLS via AbilityService, not method
    // params. Default to the owner with full access; per-test overrides narrow it.
    ability = createMockAbilityService();
    ability.getActingUserId.mockReturnValue(ACTING_USER_ID);
    primeAbilities(allowAll);
    permissions = {
      loadApiKeyScopeGraphs: jest.fn().mockResolvedValue(new Map()),
      // The key's creator holds both reads; each key narrows them to its own scopes.
      getUserRoleGraph: jest.fn().mockResolvedValue(
        ownerHolding([
          [Action.read, ResourceType.Event],
          [Action.read, ResourceType.Household],
        ]),
      ),
      // The reads judge each row by its creator's graph, as dispatch does (#727).
      loadUserRoleGraphs: jest.fn().mockResolvedValue(
        new Map([
          [
            ACTING_USER_ID,
            ownerHolding([
              [Action.read, ResourceType.Event],
              [Action.read, ResourceType.Household],
            ]),
          ],
        ]),
      ),
    };
    quotas = { consume: jest.fn().mockResolvedValue(UNCONSTRAINED), emitSoftOverages: jest.fn() };

    const { module, db: mockDb } = await createTestingModuleWithDb({
      providers: [
        WebhookSubscriptionService,
        WebhookDeliveryJudge,
        WebhookEventRegistry,
        // The REAL composer, over the mocked ability service, so the list's
        // where clause asserted below is the merge the read actually runs.
        ScopeComposer,
        { provide: WebhookVisibilityService, useValue: visibility },
        { provide: EncryptionService, useValue: encryption },
        { provide: AbilityService, useValue: ability },
        { provide: PermissionsService, useValue: permissions },
        { provide: QuotaService, useValue: quotas },
        AbilityFactory,
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue('development-secret') } },
      ],
    });

    service = module.get(WebhookSubscriptionService);
    judge = module.get(WebhookDeliveryJudge);
    registry = module.get(WebhookEventRegistry);
    compose = jest.spyOn(module.get(ScopeComposer), 'compose');
    db = mockDb;
    // Create writes inside a transaction (#552). The household share lock is
    // its one raw statement, and it finds the household live unless a case
    // says otherwise.
    unwrapTransaction(db);
    db.$queryRaw.mockResolvedValue([{ id: 'hh-1' }] as never);
    // An event-type change re-reads the row it wrote, and every write's
    // response says what stops it (#727), so that read returns a row.
    db.webhookSubscription.findUniqueOrThrow.mockResolvedValue(makeWebhookSub());
    // A reactivation reads the row's status again under the quota's lock
    // (#1967); it finds the row on unless a case says otherwise.
    db.webhookSubscription.findUnique.mockResolvedValue(makeWebhookSub());
  });

  /**
   * Every registered descriptor requires `read`, so a stricter one is stood in:
   * `EventUpdated` requires `update`, and every other type keeps its own.
   */
  const requireUpdateForEventUpdated = () => {
    const descriptorOf = registry.get.bind(registry);
    jest.spyOn(registry, 'get').mockImplementation((type) => {
      const descriptor = descriptorOf(type);

      return descriptor && type === WebhookEventType.EventUpdated
        ? { ...descriptor, requiredAction: Action.update }
        : descriptor;
    });
  };

  afterEach(() => jest.clearAllMocks());

  function baseDto(overrides: Partial<CreateWebhookSubscriptionDto> = {}): CreateWebhookSubscriptionDto {
    return {
      url: 'https://hooks.example.com/bge',
      resourceType: ResourceType.Event,
      eventTypes: [WebhookEventType.EventCreated, WebhookEventType.EventUpdated],
      ...overrides,
    };
  }

  describe('create', () => {
    it('stores the secret encrypted and reveals the generated plaintext exactly once', async () => {
      db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());

      const result = await service.create(baseDto());

      // Stored ciphertext is the encrypted form of a freshly generated whsec_ secret.
      expect(encryption.encrypt).toHaveBeenCalledWith(expect.stringMatching(/^whsec_/));
      expect(db.webhookSubscription.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            url: 'https://hooks.example.com/bge',
            status: WebhookSubscriptionStatus.Active,
            secret: expect.stringMatching(/^enc\(whsec_/),
            createdBy: { connect: { id: ACTING_USER_ID } },
            eventTypes: {
              create: [{ eventType: WebhookEventType.EventCreated }, { eventType: WebhookEventType.EventUpdated }],
            },
          }),
        }),
      );

      // Returned secret is the plaintext, never the stored ciphertext.
      expect(result.secret).toMatch(/^whsec_/);
      expect(result.secret).not.toContain('enc(');
    });

    it('records the acting API key on a webhook subscription it makes (#723)', async () => {
      ability.getActingApiKeyId.mockReturnValue('key-1');
      db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());

      await service.create(baseDto());

      expect(db.webhookSubscription.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ apiKeyId: 'key-1' }) }),
      );
    });

    it('records no key on a webhook subscription the user’s session makes (#723)', async () => {
      db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());

      await service.create(baseDto());

      expect(db.webhookSubscription.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ apiKeyId: null }) }),
      );
    });

    it('encrypts and reveals a caller-supplied secret', async () => {
      db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());

      const result = await service.create(baseDto({ secret: 'whsec_caller_supplied_secret_value' }));

      expect(encryption.encrypt).toHaveBeenCalledWith('whsec_caller_supplied_secret_value');
      expect(db.webhookSubscription.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ secret: 'enc(whsec_caller_supplied_secret_value)' }),
        }),
      );
      expect(result.secret).toBe('whsec_caller_supplied_secret_value');
    });

    it('rejects when the caller cannot read the subject (CASL-at-create)', async () => {
      primeAbilities(readsNoEvents);

      const refusal = service.create(baseDto());

      await expectRefusal(refusal, Http.Forbidden, 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN');
      expect(db.webhookSubscription.create).not.toHaveBeenCalled();
      expect(encryption.encrypt).not.toHaveBeenCalled();
    });

    it('rejects when no abilities are present', async () => {
      primeAbilities();
      await expect(service.create(baseDto())).rejects.toThrow(ForbiddenException);
      expect(db.webhookSubscription.create).not.toHaveBeenCalled();
    });

    it('requires every ability in the intersection to permit the subject', async () => {
      primeAbilities(allowAll, readsNoEvents);

      const refusal = service.create(baseDto());

      await expectRefusal(refusal, Http.Forbidden, 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN');
      expect(db.webhookSubscription.create).not.toHaveBeenCalled();
    });

    describe('the row it is about to write (#1418)', () => {
      /** Reads every event and manages the webhook subscriptions `manage` matches, as a key's scope renders them. */
      const managing = (manage: Record<string, unknown>) =>
        createPrismaAbility([
          { action: Action.read, subject: ResourceType.Event },
          { action: Action.manage, subject: ResourceType.WebhookSubscription, conditions: manage },
        ]) as AppAbility;

      const owner = managing({ createdById: ACTING_USER_ID });

      it('refuses a key whose manage scope is pinned to one subscription, since the new row matches no pin (#1418)', async () => {
        primeAbilities(owner, managing({ AND: [{ createdById: ACTING_USER_ID }, { id: 'sub-1' }] }));

        const refusal = service.create(baseDto());

        await expect(refusal).rejects.toThrow(ForbiddenException);
        await expect(refusal).rejects.toThrow(/forbidden_create/);
        expect(db.webhookSubscription.create).not.toHaveBeenCalled();
      });

      it('creates for a key whose manage scope names no subscription (#1418)', async () => {
        primeAbilities(owner, managing({ createdById: ACTING_USER_ID }));
        db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());

        await expect(service.create(baseDto())).resolves.toBeDefined();
        expect(db.webhookSubscription.create).toHaveBeenCalledTimes(1);
      });

      it("refuses an ability that manages only another user's subscriptions (#1418)", async () => {
        primeAbilities(managing({ createdById: 'user-2' }));

        await expect(service.create(baseDto())).rejects.toThrow(/forbidden_create/);
        expect(db.webhookSubscription.create).not.toHaveBeenCalled();
      });
    });

    it('rejects an event type that does not belong to the declared resource', async () => {
      const dto = baseDto({ resourceType: ResourceType.Game, eventTypes: [WebhookEventType.EventCreated] });
      await expect(service.create(dto)).rejects.toThrow(BadRequestException);
    });

    it('checks instance visibility when resourceId is scoped', async () => {
      db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());
      await service.create(baseDto({ resourceId: 'event-9' }));
      expect(visibility.isVisibleTo).toHaveBeenCalledWith(ResourceType.Event, 'event-9', [allowAll], {
        action: Action.read,
      });
    });

    it('checks the scoped instance against every ability at once, as dispatch does (#723)', async () => {
      const readEvents = createPrismaAbility([
        { action: Action.read, subject: ResourceType.Event },
        manageOwnSubscriptions,
      ]) as AppAbility;
      primeAbilities(allowAll, readEvents);
      db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());

      await service.create(baseDto({ resourceId: 'event-9' }));

      expect(visibility.isVisibleTo.mock.calls).toEqual([
        [ResourceType.Event, 'event-9', [allowAll, readEvents], { action: Action.read }],
      ]);
    });

    it("checks the scoped instance with each requested type's action (#247)", async () => {
      requireUpdateForEventUpdated();
      db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());

      await service.create(baseDto({ resourceId: 'event-9' }));

      // One check per distinct action, not per type.
      expect(visibility.isVisibleTo.mock.calls).toEqual([
        [ResourceType.Event, 'event-9', [allowAll], { action: Action.read }],
        [ResourceType.Event, 'event-9', [allowAll], { action: Action.update }],
      ]);
    });

    it('refuses an instance the caller can read but not take the stricter action on', async () => {
      requireUpdateForEventUpdated();
      visibility.isVisibleTo.mockImplementation(
        async (_subject, _id, _abilities, options) => options?.action !== Action.update,
      );

      await expectRefusal(
        service.create(baseDto({ resourceId: 'event-9' })),
        Http.Forbidden,
        'WEBHOOK_SUBSCRIPTION_INSTANCE_FORBIDDEN',
      );
      expect(db.webhookSubscription.create).not.toHaveBeenCalled();
    });

    it('checks the household for read whatever the types require', async () => {
      // The household is the subscription's container, not its subject: the
      // check asks whether the caller can see it at all.
      requireUpdateForEventUpdated();
      const eventsAndReadHousehold = createPrismaAbility([
        { action: Action.manage, subject: ResourceType.Event },
        { action: Action.read, subject: ResourceType.Household },
        manageOwnSubscriptions,
      ]) as AppAbility;
      primeAbilities(eventsAndReadHousehold);
      db.household.count.mockResolvedValue(1);
      db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());

      await service.create(baseDto({ householdId: 'hh-1' }));

      // `{}` is the clause for an unconditioned rule. Checked for `update`, the
      // clause would be the deny-all `{ OR: [] }`.
      expect(db.household.count).toHaveBeenCalledWith({ where: { id: 'hh-1', deletedAt: null, AND: [{}] } });
    });

    it('checks the household against every ability in one count (#723)', async () => {
      primeAbilities(allowAll, allowAll);
      db.household.count.mockResolvedValue(1);
      db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());

      await service.create(baseDto({ householdId: 'hh-1' }));

      expect(db.household.count).toHaveBeenCalledTimes(1);
      expect(db.household.count).toHaveBeenCalledWith({ where: { id: 'hh-1', deletedAt: null, AND: [{}, {}] } });
    });

    it('rejects when the scoped instance is not visible', async () => {
      visibility.isVisibleTo.mockResolvedValue(false);
      await expectRefusal(
        service.create(baseDto({ resourceId: 'event-9' })),
        Http.Forbidden,
        'WEBHOOK_SUBSCRIPTION_INSTANCE_FORBIDDEN',
      );
    });

    it('checks household readability when householdId is scoped', async () => {
      db.household.count.mockResolvedValue(0);
      await expectRefusal(
        service.create(baseDto({ householdId: 'hh-1' })),
        Http.Forbidden,
        'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN',
      );
    });

    describe('a household soft-deleted while the create is in flight (#552)', () => {
      beforeEach(() => {
        db.household.count.mockResolvedValue(1);
        db.webhookSubscription.create.mockResolvedValue(makeWebhookSub({ householdId: 'hh-1' }));
      });

      it("takes the household's share lock in the create's transaction, before the write", async () => {
        await service.create(baseDto({ householdId: 'hh-1' }));

        expect(db.$transaction).toHaveBeenCalledTimes(1);
        const [query] = db.$queryRaw.mock.calls[0];
        expect(rawQueryText(query)).toMatch(/FROM households h[\s\S]*FOR SHARE/);
        expect(query).toEqual(expect.objectContaining({ values: ['hh-1'] }));
        expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
          db.webhookSubscription.create.mock.invocationCallOrder[0],
        );
      });

      it('answers 403 once the lock finds the household gone, and writes nothing', async () => {
        // The readability check ran before the transaction and saw it live. A
        // request that loses the race gets the answer one arriving just after
        // the delete gets from that check: forbidden_household, not a 404.
        db.$queryRaw.mockResolvedValue([] as never);

        const refusal = service.create(baseDto({ householdId: 'hh-1' }));

        await expectRefusal(refusal, Http.Forbidden, 'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN');
        expect(db.webhookSubscription.create).not.toHaveBeenCalled();
      });

      it('takes no household lock for a subscription that names no household', async () => {
        db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());

        await service.create(baseDto());

        expect(db.$queryRaw).not.toHaveBeenCalled();
        expect(db.webhookSubscription.create).toHaveBeenCalledTimes(1);
      });
    });

    describe("the creator's webhook subscription quota (#1253)", () => {
      const overage: QuotaSoftOverageEvent = {
        scope: QuotaScope.User,
        scopeId: ACTING_USER_ID,
        resource: 'webhook_subscription_count',
        currentUsage: '3',
        attemptedAmount: '1',
        limit: '3',
      };

      // The advisory lock `consume` takes holds only for the life of the
      // transaction it is handed. Handed the root client, it would serialize
      // nothing, and two concurrent creates could both take the last place. The
      // transaction gets its own client here, so a test that passed `db` to both
      // can't mistake one for the other.
      it("takes one webhook subscription from the creator's quota, in the create's transaction", async () => {
        const tx = {
          ...db,
          webhookSubscription: {
            ...db.webhookSubscription,
            create: jest.fn().mockResolvedValue(makeWebhookSub()),
          },
        } as unknown as MockDatabaseService;
        db.$transaction.mockImplementation(((work: (client: MockDatabaseService) => Promise<unknown>) =>
          work(tx)) as never);

        await service.create(baseDto());

        expect(quotas.consume).toHaveBeenCalledWith('webhook_subscription_count', 1n, { userId: ACTING_USER_ID }, tx);
        expect(tx.webhookSubscription.create).toHaveBeenCalledTimes(1);
        expect(db.webhookSubscription.create).not.toHaveBeenCalled();
        expect(quotas.consume.mock.invocationCallOrder[0]).toBeLessThan(
          tx.webhookSubscription.create.mock.invocationCallOrder[0] as number,
        );
      });

      it('refuses with 402 past a hard quota, and writes nothing', async () => {
        quotas.consume.mockResolvedValue({
          ...UNCONSTRAINED,
          allowed: false,
          scope: QuotaScope.User,
          currentUsage: 1n,
          limit: 1n,
        });

        const error = await service.create(baseDto()).then(
          () => undefined,
          (reason: unknown) => reason,
        );

        expect(error).toBeInstanceOf(QuotaExceededException);
        expect((error as QuotaExceededException).getStatus()).toBe(402);
        expect((error as QuotaExceededException).getResponse()).toMatchObject({
          resource: 'webhook_subscription_count',
          scope: QuotaScope.User,
          limit: '1',
          currentUsage: '1',
          attemptedAmount: '1',
        });
        expect(db.webhookSubscription.create).not.toHaveBeenCalled();
        expect(quotas.emitSoftOverages).not.toHaveBeenCalled();
      });

      it('warns of a soft quota only after the transaction commits', async () => {
        quotas.consume.mockResolvedValue({ ...UNCONSTRAINED, softOverages: [overage] });
        db.webhookSubscription.create.mockResolvedValue(makeWebhookSub());
        let warnedInside: boolean | undefined;
        db.$transaction.mockImplementation((async (work: (tx: MockDatabaseService) => Promise<unknown>) => {
          const result = await work(db);
          warnedInside = quotas.emitSoftOverages.mock.calls.length > 0;

          return result;
        }) as never);

        await service.create(baseDto());

        expect(warnedInside).toBe(false);
        expect(quotas.emitSoftOverages).toHaveBeenCalledWith([overage]);
      });

      it('warns of nothing when the insert fails', async () => {
        quotas.consume.mockResolvedValue({ ...UNCONSTRAINED, softOverages: [overage] });
        db.webhookSubscription.create.mockRejectedValue(new Error('insert failed'));

        await expect(service.create(baseDto())).rejects.toThrow('insert failed');

        expect(quotas.emitSoftOverages).not.toHaveBeenCalled();
      });

      it('takes nothing from the quota for a create the household lock refuses', async () => {
        db.household.count.mockResolvedValue(1);
        db.$queryRaw.mockResolvedValue([] as never);

        await expectRefusal(
          service.create(baseDto({ householdId: 'hh-1' })),
          Http.Forbidden,
          'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN',
        );

        expect(quotas.consume).not.toHaveBeenCalled();
      });
    });
  });

  describe('reads redact the secret', () => {
    it('getById never returns the stored ciphertext', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub({ secret: 'enc(whsec_x)' }));
      const result = await service.getById('sub-1');
      expect(result.secret).toBe(WEBHOOK_SECRET_REDACTED);
    });

    it('list redacts every row', async () => {
      db.webhookSubscription.findMany.mockResolvedValue([
        makeWebhookSub({ id: 'sub-1', secret: 'enc(whsec_a)' }),
        makeWebhookSub({ id: 'sub-2', secret: 'enc(whsec_b)' }),
      ]);
      const result = await service.list();
      expect(result.map((s) => s.secret)).toEqual([WEBHOOK_SECRET_REDACTED, WEBHOOK_SECRET_REDACTED]);
    });
  });

  /**
   * #727. A webhook subscription whose creator lost the authority stays on,
   * and delivers nothing. Every one the API returns says what stops it,
   * judged when it is read.
   */
  describe('says what stops each delivery (#727)', () => {
    const lostHousehold = {
      code: 'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN' as const,
      message: t('errors.webhook_subscription.forbidden_household', { householdId: 'hh-1' }),
    };
    let judged: jest.SpyInstance;

    beforeEach(() => {
      judged = jest
        .spyOn(judge, 'stopsForRows')
        .mockImplementation(
          async (rows) => new Map(rows.map((row) => [row.id, row.householdId ? [lostHousehold] : []])),
        );
    });

    it('judges every listed webhook subscription in one pass', async () => {
      db.webhookSubscription.findMany.mockResolvedValue([
        makeWebhookSub({ id: 'sub-1', householdId: 'hh-1' }),
        makeWebhookSub({ id: 'sub-2' }),
      ]);

      const result = await service.list();

      expect(judged).toHaveBeenCalledTimes(1);
      expect(result.map(({ id, deliveryStoppedBy }) => [id, deliveryStoppedBy])).toEqual([
        ['sub-1', [lostHousehold]],
        ['sub-2', []],
      ]);
      expect(result.map(({ secret }) => secret)).toEqual([WEBHOOK_SECRET_REDACTED, WEBHOOK_SECRET_REDACTED]);
    });

    it('says what stops the one read by id', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub({ householdId: 'hh-1' }));

      await expect(service.getById('sub-1')).resolves.toEqual(
        expect.objectContaining({ deliveryStoppedBy: [lostHousehold], secret: WEBHOOK_SECRET_REDACTED }),
      );
    });

    it.each([
      ['update', () => service.update('sub-1', { url: 'https://new.example.com/hook' })],
      ['disable', () => service.disable('sub-1')],
    ])('says what stops the one %s returns', async (_write, write) => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub({ householdId: 'hh-1' }));
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub({ householdId: 'hh-1' }));

      await expect(write()).resolves.toEqual(expect.objectContaining({ deliveryStoppedBy: [lostHousehold] }));
    });

    // The write's checks ran with the request's cached abilities, so its
    // answer is judged as a read judges it, from the database graph.
    it('judges the row a create wrote, as a read would, and still reveals its secret', async () => {
      db.webhookSubscription.create.mockResolvedValue(makeWebhookSub({ householdId: 'hh-1' }));

      const result = await service.create(baseDto({ householdId: 'hh-1', secret: 'whsec_plain' }));

      expect(judged).toHaveBeenCalledTimes(1);
      expect(result).toEqual(expect.objectContaining({ deliveryStoppedBy: [lostHousehold], secret: 'whsec_plain' }));
    });

    it('judges the row a reactivation wrote, as a read would', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(
        makeWebhookSub({
          status: WebhookSubscriptionStatus.Disabled,
          householdId: 'hh-1',
          eventTypes: [makeEventType({ eventType: WebhookEventType.EventCreated })],
        }),
      );
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub({ householdId: 'hh-1' }));

      const result = await service.reactivate('sub-1');

      expect(judged).toHaveBeenCalledTimes(1);
      expect(result.deliveryStoppedBy).toEqual([lostHousehold]);
    });

    it('answers a committed update with its rotated secret and a null judgment when judging it fails', async () => {
      judged.mockRejectedValue(new Error('connection reset'));
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub());

      await expect(service.update('sub-1', { secret: 'whsec_rotated' })).resolves.toEqual(
        expect.objectContaining({ deliveryStoppedBy: null, secret: 'whsec_rotated' }),
      );
    });

    it('answers a committed disable with a null judgment when judging it fails', async () => {
      judged.mockRejectedValue(new Error('connection reset'));
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub());

      await expect(service.disable('sub-1')).resolves.toEqual(
        expect.objectContaining({ deliveryStoppedBy: null, secret: WEBHOOK_SECRET_REDACTED }),
      );
    });

    it('lets a failed judgment fail a read, which committed nothing', async () => {
      judged.mockRejectedValue(new Error('connection reset'));
      db.webhookSubscription.findMany.mockResolvedValue([makeWebhookSub()]);

      await expect(service.list()).rejects.toThrow('connection reset');
    });
  });

  /**
   * #515. The list declares its own set, the acting user's live
   * subscriptions, and the ceiling clips it. It used to filter on the owner
   * and ask for no ceiling at all, so an API key scoped to one subscription
   * listed every subscription its owner had.
   */
  describe('list', () => {
    it("asks the composer for its where clause, declaring the acting user's live subscriptions", async () => {
      db.webhookSubscription.findMany.mockResolvedValue([]);

      await service.list();

      expect(compose).toHaveBeenCalledWith(ResourceType.WebhookSubscription, Action.read, {
        createdById: ACTING_USER_ID,
        deletedAt: null,
      });
      expect(db.webhookSubscription.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { createdById: ACTING_USER_ID, deletedAt: null, AND: [MOCK_RESOURCE_CONDITION] },
        }),
      );
    });

    // PROVISIONAL (#395). "My subscriptions" has no meaning for an actor with
    // no user behind it, and the refusal must not soften into an empty list.
    it('refuses an actor kind with no user behind it, with a message about reading', async () => {
      ability.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      const rejection: unknown = await service.list().catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.access'));
      expect(db.webhookSubscription.findMany).not.toHaveBeenCalled();
    });
  });

  describe('getById', () => {
    it('scopes by the acting user and the read ceiling, and throws NotFound when absent', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(null);
      await expect(service.getById('sub-x')).rejects.toThrow(NotFoundException);
      expect(ability.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.WebhookSubscription, Action.read);
      expect(db.webhookSubscription.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'sub-x', createdById: ACTING_USER_ID, deletedAt: null, AND: [MOCK_RESOURCE_CONDITION] },
        }),
      );
    });

    // PROVISIONAL (#395), and the list's refusal: the by-id routes, writes
    // included, read through here, so they refuse a userless actor as it does.
    it('refuses an actor kind with no user behind it, as the list does', async () => {
      ability.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      const rejection: unknown = await service.getById('sub-x').catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.access'));
      expect(db.webhookSubscription.findFirst).not.toHaveBeenCalled();
    });
  });

  /**
   * #590. Each write used to read the row through `getById` and then write
   * `where: { id }`, so a restriction held at the ability layer never reached
   * it: an API key with `read` on every subscription and `manage` on one could
   * still PATCH another. Each write now carries its own action's ceiling, and
   * a refused write is a 403. The ceilings are told apart by action so the
   * test can see which one reached the write.
   */
  describe('writes carry their own ceiling', () => {
    const ceilingFor = (action: Action) => ({ ceiling: action });

    beforeEach(() => {
      ability.getCurrentResourceConditions.mockImplementation((_type, action) => [ceilingFor(action as Action)]);
      db.webhookSubscription.findFirst.mockResolvedValue(
        makeWebhookSub({ eventTypes: [makeEventType({ eventType: WebhookEventType.EventCreated })] }),
      );
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub());
      db.webhookSubscription.findUniqueOrThrow.mockResolvedValue(makeWebhookSub());
    });

    type Refusal = 'common.forbidden.update' | 'common.forbidden.delete';
    const writes: [string, Action, () => Promise<unknown>, Refusal][] = [
      [
        'update',
        Action.update,
        () => service.update('sub-1', { url: 'https://new.example.com/hook' }),
        'common.forbidden.update',
      ],
      [
        'update of the event types',
        Action.update,
        () => service.update('sub-1', { eventTypes: [WebhookEventType.EventUpdated] }),
        'common.forbidden.update',
      ],
      ['disable', Action.update, () => service.disable('sub-1'), 'common.forbidden.update'],
      ['reactivate', Action.update, () => service.reactivate('sub-1'), 'common.forbidden.update'],
      ['remove', Action.delete, () => service.remove('sub-1'), 'common.forbidden.delete'],
    ];

    it.each(writes)(
      '%s writes through the %s ceiling, after reading through the read one',
      async (_name, action, write) => {
        await write();

        expect(db.webhookSubscription.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ id: 'sub-1', AND: [ceilingFor(Action.read)] }) }),
        );
        expect(db.webhookSubscription.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'sub-1', deletedAt: null, AND: [ceilingFor(action)] } }),
        );
      },
    );

    const dependentRecordNotFound = () =>
      new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
        code: 'P2025',
        clientVersion: 'test',
      });

    // The check passed again after the write matched nothing, so the row is
    // still live and the actor may still read it: the ceiling refused the
    // write. That is a 403, not a 500 and not a 404.
    it.each(writes)('%s answers 403 when its ceiling refuses the row', async (_name, _action, write, message) => {
      db.webhookSubscription.update.mockRejectedValue(dependentRecordNotFound());

      const rejection: unknown = await write().catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t(message));
      expect(db.webhookSubscription.findFirst).toHaveBeenCalledTimes(2);
    });

    // The write requires a live row, so one deleted after the check matches
    // nothing. Nothing restores a deleted webhook subscription, so running the
    // check again tells that apart from the ceiling's refusal.
    it.each(writes)(
      '%s answers 404 when the row was deleted before the write, as a second request would (#767)',
      async (_name, _action, write) => {
        db.webhookSubscription.findFirst
          .mockResolvedValueOnce(
            makeWebhookSub({ eventTypes: [makeEventType({ eventType: WebhookEventType.EventCreated })] }),
          )
          .mockResolvedValueOnce(null);
        db.webhookSubscription.update.mockRejectedValue(dependentRecordNotFound());

        await expect(write()).rejects.toThrow(
          new NotFoundException(t('errors.webhook_subscription.not_found', { id: 'sub-1' })),
        );
        expect(db.webhookSubscription.findFirst).toHaveBeenCalledTimes(2);
      },
    );

    it.each(writes)('%s passes any other failure through unchanged', async (_name, _action, write) => {
      const failure = new Error('connection reset');
      db.webhookSubscription.update.mockRejectedValue(failure);

      await expect(write()).rejects.toBe(failure);
    });

    it.each(writes)(
      '%s through a key matches only that key’s own webhook subscriptions (#723)',
      async (_name, action, write) => {
        ability.getActingApiKeyId.mockReturnValue('key-1');
        db.webhookSubscription.findFirst.mockResolvedValue(
          makeWebhookSub({
            apiKeyId: 'key-1',
            eventTypes: [makeEventType({ eventType: WebhookEventType.EventCreated })],
          }),
        );

        await write();

        expect(db.webhookSubscription.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'sub-1', deletedAt: null, AND: [ceilingFor(action)], apiKeyId: 'key-1' },
          }),
        );
      },
    );

    // A refusal a ceiling's 403 would hide: the key may hold the permission,
    // and the client is told which rule refused it.
    it.each([
      ['the user’s session', null],
      ['another key', 'key-2'],
    ])(
      'refuses a key a write to a webhook subscription %s made, with its own message (#723)',
      async (_maker, madeThrough) => {
        ability.getActingApiKeyId.mockReturnValue('key-1');
        db.webhookSubscription.findFirst.mockResolvedValue(
          makeWebhookSub({
            apiKeyId: madeThrough,
            eventTypes: [makeEventType({ eventType: WebhookEventType.EventCreated })],
          }),
        );

        for (const [, , write] of writes) {
          const rejection: unknown = await write().catch((error: unknown) => error);

          expect(rejection).toBeInstanceOf(ForbiddenException);
          expect((rejection as ForbiddenException).getResponse()).toEqual(
            t('errors.webhook_subscription.forbidden_other_key'),
          );
        }

        expect(db.webhookSubscription.update).not.toHaveBeenCalled();
      },
    );

    it.each(writes)(
      '%s through the user’s session is not limited by key, and leaves the key alone (#723)',
      async (_name, _action, write) => {
        await write();

        const [{ where, data }] = db.webhookSubscription.update.mock.calls[0];
        expect(where).not.toHaveProperty('apiKeyId');
        expect(data).not.toHaveProperty('apiKeyId');
      },
    );
  });

  describe('update', () => {
    // A nested write would read the row's id through the guard, then update by
    // id alone, so a PATCH queued behind a delete would rewrite a deleted
    // webhook subscription's event types. The guarded UPDATE goes first and
    // names a column, so it is the statement that waits and re-checks.
    it('replaces the event types after a guarded UPDATE of the row, in one transaction (#767)', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());
      db.webhookSubscription.findUniqueOrThrow.mockResolvedValue(
        makeWebhookSub({ eventTypes: [makeEventType({ eventType: WebhookEventType.EventUpdated })] }),
      );

      const result = await service.update('sub-1', { eventTypes: [WebhookEventType.EventUpdated] });

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(db.webhookSubscription.update).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'sub-1', deletedAt: null }),
        data: { url: undefined, secret: undefined, updatedAt: expect.any(Date) },
        select: { id: true },
      });
      expect(db.webhookSubscriptionEventType.deleteMany).toHaveBeenCalledWith({ where: { subscriptionId: 'sub-1' } });
      expect(db.webhookSubscriptionEventType.createMany).toHaveBeenCalledWith({
        data: [{ subscriptionId: 'sub-1', eventType: WebhookEventType.EventUpdated }],
      });
      const [update] = db.webhookSubscription.update.mock.invocationCallOrder;
      const [deleteMany] = db.webhookSubscriptionEventType.deleteMany.mock.invocationCallOrder;
      const [createMany] = db.webhookSubscriptionEventType.createMany.mock.invocationCallOrder;
      expect(update).toBeLessThan(deleteMany);
      expect(deleteMany).toBeLessThan(createMany);
      expect(result.eventTypes.map(({ eventType }) => eventType)).toEqual([WebhookEventType.EventUpdated]);
    });

    it('writes a PATCH without event types in one guarded UPDATE, outside a transaction', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub());

      await service.update('sub-1', { url: 'https://new.example.com/hook' });

      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.webhookSubscriptionEventType.deleteMany).not.toHaveBeenCalled();
    });

    // `@IsOptional()` skips its validators for `null`, so `eventTypes: null`
    // reaches the service. It leaves the event types alone, as it did before
    // the event-type write moved out of the nested write (#767).
    it('leaves the event types alone when a PATCH sends them as null', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub());
      const dto = { url: 'https://new.example.com/hook', eventTypes: null } as unknown as UpdateWebhookSubscriptionDto;

      await service.update('sub-1', dto);

      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.webhookSubscriptionEventType.deleteMany).not.toHaveBeenCalled();
      expect(db.webhookSubscription.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ url: 'https://new.example.com/hook' }) }),
      );
    });

    it('re-encrypts and reveals a rotated secret', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub());

      const result = await service.update('sub-1', { secret: 'whsec_rotated_value_1234567890' });

      expect(encryption.encrypt).toHaveBeenCalledWith('whsec_rotated_value_1234567890');
      expect(db.webhookSubscription.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ secret: 'enc(whsec_rotated_value_1234567890)' }) }),
      );
      expect(result.secret).toBe('whsec_rotated_value_1234567890');
    });

    it('redacts when the update does not rotate the secret', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());

      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub());

      const result = await service.update('sub-1', { url: 'https://new.example.com/hook' });

      expect(db.webhookSubscription.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ secret: undefined }) }),
      );
      expect(result.secret).toBe(WEBHOOK_SECRET_REDACTED);
    });

    it('throws when the DTO is empty', async () => {
      await expect(service.update('sub-1', {})).rejects.toThrow(BadRequestException);
    });

    it('refuses an eventTypes change when abilities are empty', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());
      primeAbilities();
      await expect(service.update('sub-1', { eventTypes: [WebhookEventType.EventCreated] })).rejects.toThrow(
        ForbiddenException,
      );
      expect(db.webhookSubscription.update).not.toHaveBeenCalled();
    });

    it("re-checks a scoped instance with the new types' actions (#247)", async () => {
      // A type that requires more than the subscription's current ones must not
      // be added by PATCH past the check creation would have run.
      requireUpdateForEventUpdated();
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub({ resourceId: 'event-9' }));
      visibility.isVisibleTo.mockResolvedValue(false);

      await expectRefusal(
        service.update('sub-1', { eventTypes: [WebhookEventType.EventUpdated] }),
        Http.Forbidden,
        'WEBHOOK_SUBSCRIPTION_INSTANCE_FORBIDDEN',
      );
      expect(visibility.isVisibleTo).toHaveBeenCalledWith(ResourceType.Event, 'event-9', [allowAll], {
        action: Action.update,
      });
      expect(db.webhookSubscription.update).not.toHaveBeenCalled();
    });

    it('leaves an unscoped subscription to the subject check on an eventTypes change', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub());

      await service.update('sub-1', { eventTypes: [WebhookEventType.EventUpdated] });

      expect(visibility.isVisibleTo).not.toHaveBeenCalled();
    });

    it('refuses an eventTypes change the caller cannot read', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());
      primeAbilities(denyAll);
      await expectRefusal(
        service.update('sub-1', { eventTypes: [WebhookEventType.EventCreated] }),
        Http.Forbidden,
        'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN',
      );
    });

    describe('by the user’s session, of a webhook subscription made through a key (#723)', () => {
      beforeEach(() => {
        db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub({ apiKeyId: 'key-1' }));
        db.webhookSubscription.update.mockResolvedValue(makeWebhookSub());
      });

      // Dispatch would drop every event of a type the key can't reach, so the
      // change would answer 200 for nothing.
      it('refuses an event type the key can’t reach', async () => {
        permissions.loadApiKeyScopeGraphs.mockResolvedValue(
          new Map([['key-1', usableKey([[Action.read, ResourceType.Household]])]]),
        );

        await expectRefusal(
          service.update('sub-1', { eventTypes: [WebhookEventType.EventCreated] }),
          Http.Forbidden,
          'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN',
        );
        expect(permissions.loadApiKeyScopeGraphs).toHaveBeenCalledWith(['key-1']);
        expect(db.webhookSubscription.update).not.toHaveBeenCalled();
      });

      it('accepts an event type the key reaches', async () => {
        permissions.loadApiKeyScopeGraphs.mockResolvedValue(
          new Map([['key-1', usableKey([[Action.read, ResourceType.Event]])]]),
        );

        await service.update('sub-1', { eventTypes: [WebhookEventType.EventCreated] });

        expect(db.webhookSubscription.update).toHaveBeenCalled();
      });

      it('refuses an eventTypes change once the key is deleted, disabled or expired, with its own message', async () => {
        const rejection = await expectRefusal(
          service.update('sub-1', { eventTypes: [WebhookEventType.EventCreated] }),
          Http.Conflict,
          'WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE',
        );
        expect(rejection.getResponse()).toEqual(
          expect.objectContaining({ message: t('errors.webhook_subscription.api_key_unusable') }),
        );
        expect(db.webhookSubscription.update).not.toHaveBeenCalled();
      });

      it('reads no key for a change that leaves the event types alone', async () => {
        await service.update('sub-1', { url: 'https://new.example.com/hook' });

        expect(permissions.loadApiKeyScopeGraphs).not.toHaveBeenCalled();
        expect(db.webhookSubscription.update).toHaveBeenCalled();
      });
    });
  });

  describe('disable', () => {
    it('sets Disabled status, disabledAt, and redacts', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub({ secret: 'enc(x)' }));

      const result = await service.disable('sub-1');

      expect(db.webhookSubscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'sub-1', deletedAt: null, AND: [MOCK_RESOURCE_CONDITION] },
          data: expect.objectContaining({ status: WebhookSubscriptionStatus.Disabled, disabledAt: expect.any(Date) }),
        }),
      );

      expect(result.secret).toBe(WEBHOOK_SECRET_REDACTED);
    });
  });

  describe('reactivate', () => {
    it("resets the failure counter, re-checks each type's action, and redacts", async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(
        makeWebhookSub({ eventTypes: [makeEventType({ eventType: WebhookEventType.EventCreated })] }),
      );
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub({ secret: 'enc(x)' }));

      const result = await service.reactivate('sub-1');

      expect(db.webhookSubscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: WebhookSubscriptionStatus.Active,
            consecutiveFailures: 0,
            disabledAt: null,
          }),
        }),
      );
      expect(result.secret).toBe(WEBHOOK_SECRET_REDACTED);
    });

    it("refuses to reactivate when a type's action is no longer granted", async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(
        makeWebhookSub({ eventTypes: [makeEventType({ eventType: WebhookEventType.EventCreated })] }),
      );
      primeAbilities(denyAll);
      await expectRefusal(service.reactivate('sub-1'), Http.Forbidden, 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN');
    });

    it('re-checks instance scope and refuses when the resourceId is no longer visible', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(
        makeWebhookSub({
          resourceId: 'event-9',
          eventTypes: [
            makeEventType({
              eventType: WebhookEventType.EventCreated,
            }),
          ],
        }),
      );
      visibility.isVisibleTo.mockResolvedValue(false);

      await expectRefusal(service.reactivate('sub-1'), Http.Forbidden, 'WEBHOOK_SUBSCRIPTION_INSTANCE_FORBIDDEN');
      expect(visibility.isVisibleTo).toHaveBeenCalledWith(ResourceType.Event, 'event-9', [allowAll], {
        action: Action.read,
      });
      expect(db.webhookSubscription.update).not.toHaveBeenCalled();
    });

    it('re-checks household scope and refuses when the household is no longer readable', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(
        makeWebhookSub({
          resourceType: ResourceType.Event,
          resourceId: null,
          householdId: 'hh-1',
          eventTypes: [makeEventType({ eventType: WebhookEventType.EventCreated })],
        }),
      );
      db.household.count.mockResolvedValue(0);

      await expectRefusal(service.reactivate('sub-1'), Http.Forbidden, 'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN');
      expect(db.webhookSubscription.update).not.toHaveBeenCalled();
    });

    it('refuses with no abilities present', async () => {
      primeAbilities();
      await expect(service.reactivate('sub-1')).rejects.toThrow(ForbiddenException);
    });

    // A subscription that is off takes no place in its creator's quota, so
    // turning it back on takes one.
    describe("the creator's webhook subscription quota (#1253)", () => {
      const off = (status: WebhookSubscriptionStatus) =>
        makeWebhookSub({
          status,
          createdById: 'creator-1',
          eventTypes: [makeEventType({ eventType: WebhookEventType.EventCreated })],
        });

      // The decision rests on the status as read under the lock, not as the
      // request first read it (#1967).
      const readUnderLock = (status: WebhookSubscriptionStatus) => {
        db.webhookSubscription.findFirst.mockResolvedValue(off(WebhookSubscriptionStatus.Active));
        db.webhookSubscription.findUnique.mockResolvedValue(off(status));
      };

      const placesTaken = () => quotas.consume.mock.calls.filter(([, amount]) => amount === 1n);

      beforeEach(() => {
        db.webhookSubscription.update.mockResolvedValue(makeWebhookSub());
      });

      // The quota's lock holds only for the transaction it is handed, so the
      // place and the write have to share one. The transaction gets its own
      // client, so a test can't mistake the root client for it.
      it.each([WebhookSubscriptionStatus.Disabled, WebhookSubscriptionStatus.Failed])(
        'takes one place from the creator’s quota for one that is %s, in the write’s transaction',
        async (status) => {
          db.webhookSubscription.findFirst.mockResolvedValue(off(status));
          const tx = {
            ...db,
            webhookSubscription: {
              ...db.webhookSubscription,
              findUnique: jest.fn().mockResolvedValue(off(status)),
              update: jest.fn().mockResolvedValue(makeWebhookSub()),
            },
          } as unknown as MockDatabaseService;
          db.$transaction.mockImplementation(((work: (client: MockDatabaseService) => Promise<unknown>) =>
            work(tx)) as never);

          await service.reactivate('sub-1');

          expect(quotas.consume).toHaveBeenCalledWith('webhook_subscription_count', 1n, { userId: 'creator-1' }, tx);
          expect(tx.webhookSubscription.update).toHaveBeenCalledTimes(1);
          expect(db.webhookSubscription.update).not.toHaveBeenCalled();
          expect(quotas.consume.mock.invocationCallOrder[1]).toBeLessThan(
            tx.webhookSubscription.update.mock.invocationCallOrder[0] as number,
          );
        },
      );

      // A disable doesn't take the quota's lock, so without it a disable could
      // commit, and a create take the freed place, between the status read and
      // the write. The lock is taken first, and the status read after it, in
      // the write's transaction.
      it('reads the status again under the quota’s lock, in the write’s transaction (#1967)', async () => {
        db.webhookSubscription.findFirst.mockResolvedValue(off(WebhookSubscriptionStatus.Active));
        const tx = {
          ...db,
          webhookSubscription: {
            ...db.webhookSubscription,
            findUnique: jest.fn().mockResolvedValue(off(WebhookSubscriptionStatus.Active)),
            update: jest.fn().mockResolvedValue(makeWebhookSub()),
          },
        } as unknown as MockDatabaseService;
        db.$transaction.mockImplementation(((work: (client: MockDatabaseService) => Promise<unknown>) =>
          work(tx)) as never);

        await service.reactivate('sub-1');

        expect(quotas.consume).toHaveBeenCalledWith('webhook_subscription_count', 0n, { userId: 'creator-1' }, tx);
        expect(tx.webhookSubscription.findUnique).toHaveBeenCalledWith({
          where: { id: 'sub-1' },
          select: { status: true },
        });
        expect(quotas.consume.mock.invocationCallOrder[0]).toBeLessThan(
          tx.webhookSubscription.findUnique.mock.invocationCallOrder[0] as number,
        );
      });

      it.each([WebhookSubscriptionStatus.Disabled, WebhookSubscriptionStatus.Failed])(
        'takes a place for one read as on that is %s by the time the lock is held (#1967)',
        async (status) => {
          readUnderLock(status);

          await service.reactivate('sub-1');

          expect(placesTaken()).toHaveLength(1);
          expect(db.webhookSubscription.update).toHaveBeenCalledTimes(1);
        },
      );

      it('refuses with 402 one read as on that is off by the time the lock is held and the quota is full (#1967)', async () => {
        readUnderLock(WebhookSubscriptionStatus.Disabled);
        quotas.consume.mockImplementation(async (_resource, amount) =>
          amount === 1n
            ? { ...UNCONSTRAINED, allowed: false, scope: QuotaScope.User, currentUsage: 2n, limit: 2n }
            : UNCONSTRAINED,
        );

        await expect(service.reactivate('sub-1')).rejects.toBeInstanceOf(QuotaExceededException);
        expect(db.webhookSubscription.update).not.toHaveBeenCalled();
      });

      it('takes nothing more for one already on, which the quota already counts', async () => {
        readUnderLock(WebhookSubscriptionStatus.Active);

        await service.reactivate('sub-1');

        expect(placesTaken()).toHaveLength(0);
        expect(db.webhookSubscription.update).toHaveBeenCalledTimes(1);
      });

      // An admin may lower the limit below what is already on. Taking the lock
      // consumes nothing, and its refusal says only that usage is already over.
      it('turns on one that stays on even when usage is already past the limit (#1967)', async () => {
        readUnderLock(WebhookSubscriptionStatus.Active);
        quotas.consume.mockResolvedValue({
          ...UNCONSTRAINED,
          allowed: false,
          scope: QuotaScope.User,
          currentUsage: 3n,
          limit: 2n,
        });

        await service.reactivate('sub-1');

        expect(placesTaken()).toHaveLength(0);
        expect(db.webhookSubscription.update).toHaveBeenCalledTimes(1);
      });

      it('refuses with 402 when the quota is already full, and writes nothing', async () => {
        db.webhookSubscription.findFirst.mockResolvedValue(off(WebhookSubscriptionStatus.Failed));
        db.webhookSubscription.findUnique.mockResolvedValue(off(WebhookSubscriptionStatus.Failed));
        quotas.consume.mockResolvedValue({
          ...UNCONSTRAINED,
          allowed: false,
          scope: QuotaScope.User,
          currentUsage: 2n,
          limit: 2n,
        });

        const error = await service.reactivate('sub-1').then(
          () => undefined,
          (reason: unknown) => reason,
        );

        expect(error).toBeInstanceOf(QuotaExceededException);
        expect((error as QuotaExceededException).getResponse()).toMatchObject({
          resource: 'webhook_subscription_count',
          scope: QuotaScope.User,
          limit: '2',
          currentUsage: '2',
          attemptedAmount: '1',
        });
        expect(db.webhookSubscription.update).not.toHaveBeenCalled();
        expect(quotas.emitSoftOverages).not.toHaveBeenCalled();
      });

      it('warns of a soft quota only after the transaction commits', async () => {
        const overage: QuotaSoftOverageEvent = {
          scope: QuotaScope.User,
          scopeId: 'creator-1',
          resource: 'webhook_subscription_count',
          currentUsage: '3',
          attemptedAmount: '1',
          limit: '3',
        };
        readUnderLock(WebhookSubscriptionStatus.Disabled);
        quotas.consume.mockResolvedValue({ ...UNCONSTRAINED, softOverages: [overage] });
        let warnedInside: boolean | undefined;
        db.$transaction.mockImplementation((async (work: (tx: MockDatabaseService) => Promise<unknown>) => {
          const result = await work(db);
          warnedInside = quotas.emitSoftOverages.mock.calls.length > 0;

          return result;
        }) as never);

        await service.reactivate('sub-1');

        expect(warnedInside).toBe(false);
        expect(quotas.emitSoftOverages).toHaveBeenCalledWith([overage]);
      });
    });

    describe('a webhook subscription made through a key (#723)', () => {
      const madeThroughKey = makeWebhookSub({
        apiKeyId: 'key-1',
        resourceId: 'event-9',
        eventTypes: [makeEventType({ eventType: WebhookEventType.EventCreated })],
      });

      beforeEach(() => {
        db.webhookSubscription.findFirst.mockResolvedValue(madeThroughKey);
        db.webhookSubscription.update.mockResolvedValue(makeWebhookSub());
      });

      // Dispatch delivers nothing through a key that's gone, so reactivating
      // would answer 200 for a webhook subscription that never delivers.
      it.each([
        ['deleted, disabled or expired', new Map<string, ApikeyWithScopes>()],
        ['not its creator’s own', new Map([['key-1', usableKey([[Action.read, ResourceType.Event]], 'someone-else')]])],
      ])('refuses the user’s session once its key is %s, with its own message', async (_state, keys) => {
        permissions.loadApiKeyScopeGraphs.mockResolvedValue(keys);

        const rejection = await expectRefusal(
          service.reactivate('sub-1'),
          Http.Conflict,
          'WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE',
        );
        expect(rejection.getResponse()).toEqual(
          expect.objectContaining({ message: t('errors.webhook_subscription.api_key_unusable') }),
        );
        expect(db.webhookSubscription.update).not.toHaveBeenCalled();
      });

      // The key's half renders its scopes where its creator holds them, so it
      // is built from the creator's graph; the owner's half is the session's
      // own ability (#266).
      it('re-checks the user’s session against the key too, as dispatch will judge it', async () => {
        permissions.loadApiKeyScopeGraphs.mockResolvedValue(
          new Map([['key-1', usableKey([[Action.read, ResourceType.Event]])]]),
        );

        await service.reactivate('sub-1');

        const [, , abilities] = visibility.isVisibleTo.mock.calls[0];
        expect(permissions.getUserRoleGraph).toHaveBeenCalledWith(ACTING_USER_ID);
        expect(abilities).toHaveLength(2);
        expect(abilities[0]).toBe(allowAll);
        expect(abilities[1].can(Action.read, 'Event')).toBe(true);
        expect(abilities[1].can(Action.read, 'Household')).toBe(false);
        expect(db.webhookSubscription.update).toHaveBeenCalled();
      });

      // With no creator graph there is nowhere for the key's scopes to render,
      // and dispatch would deliver nothing through it.
      it('refuses with api_key_unusable when the key’s owner graph is gone (#266)', async () => {
        permissions.loadApiKeyScopeGraphs.mockResolvedValue(
          new Map([['key-1', usableKey([[Action.read, ResourceType.Event]])]]),
        );
        permissions.getUserRoleGraph.mockResolvedValue(null);

        const rejection = await expectRefusal(
          service.reactivate('sub-1'),
          Http.Conflict,
          'WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE',
        );
        expect(rejection.getResponse()).toEqual(
          expect.objectContaining({ message: t('errors.webhook_subscription.api_key_unusable') }),
        );
        expect(db.webhookSubscription.update).not.toHaveBeenCalled();
      });

      it('reads no key when the key reactivates its own', async () => {
        ability.getActingApiKeyId.mockReturnValue('key-1');

        await service.reactivate('sub-1');

        expect(permissions.loadApiKeyScopeGraphs).not.toHaveBeenCalled();
        expect(visibility.isVisibleTo).toHaveBeenCalledWith(ResourceType.Event, 'event-9', [allowAll], {
          action: Action.read,
        });
      });
    });
  });

  describe('remove', () => {
    it('soft-deletes and redacts', async () => {
      db.webhookSubscription.findFirst.mockResolvedValue(makeWebhookSub());
      db.webhookSubscription.update.mockResolvedValue(makeWebhookSub({ secret: 'enc(x)' }));

      const result = await service.remove('sub-1');

      expect(db.webhookSubscription.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ deletedAt: expect.any(Date) }) }),
      );
      expect(result.secret).toBe(WEBHOOK_SECRET_REDACTED);
    });
  });
});
