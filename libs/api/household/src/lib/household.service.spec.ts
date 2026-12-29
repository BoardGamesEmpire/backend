import type { Household } from '@bge/database';
import {
  Action,
  HouseholdMembershipOrigin,
  MemberInvitePolicy,
  MemberSharePolicy,
  Prisma,
  QuotaScope,
  Reach,
  ResourceType,
  showsProfileTo,
  SystemRole,
} from '@bge/database';
import { uniqueViolationWithoutMeta } from '@bge/database/testing';
import { t } from '@bge/i18n';
import type { InviteRevokedEvent } from '@bge/invites';
import { InviteService } from '@bge/invites';
import { AbilityService, PermissionsService, ScopeComposer } from '@bge/permissions';
import type { QuotaRefusal, QuotaSoftOverageEvent } from '@bge/quota';
import { QuotaExceededException, QuotaService } from '@bge/quota';
import type { MockDatabaseService } from '@bge/testing';
import {
  createMockDatabaseService,
  createTestingModuleWithDb,
  paginationQuery,
  rawQueryText,
  unwrapTransaction,
} from '@bge/testing';
import { WebhookEventType } from '@bge/webhooks';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http, PrismaError } from '@status/codes';
import { HouseholdEvents } from './constants/household-events.constant';
import { HouseholdEventPublisher } from './events/household-event.publisher';
import {
  HouseholdCreatedEvent,
  HouseholdDeletedEvent,
  HouseholdRestoredEvent,
  HouseholdUpdatedEvent,
} from './events/household.events';
import { HouseholdService } from './household.service';
import { MEMBER_SELECT } from './read-shapes';
import { ROSTER_ORDER } from './roster.util';

const COND = { id: 'sentinel-condition' };

/** A household as an edit reads it under the lock: its own columns and its settings (#245). */
const STORED = {
  id: 'hh-1',
  name: 'Home',
  description: 'Games on Fridays',
  image: null,
  reach: Reach.Private,
  languageTagId: 'tag-en',
  settings: {
    memberInvitePolicy: MemberInvitePolicy.Off,
    memberSharePolicy: MemberSharePolicy.Direct,
    gamePoolReach: Reach.Private,
  },
};

/** What `household_count` answers a user who has created as many households as they may (#1931). */
const FULL_QUOTA: QuotaRefusal = {
  allowed: false,
  scope: QuotaScope.User,
  limit: 1n,
  currentUsage: 1n,
  period: null,
  nextPlaceAt: null,
  softOverage: false,
  constraints: [],
  softOverages: [],
};

const quotaExceeded = () => new QuotaExceededException('household_count', FULL_QUOTA, 1n);

/** The warning of a create past a soft quota (#1931). */
const OVERAGE: QuotaSoftOverageEvent = {
  scope: QuotaScope.User,
  scopeId: 'user-1',
  resource: 'household_count',
  currentUsage: '1',
  attemptedAmount: '1',
  limit: '1',
};

/** The household row lock a role transition takes, which an edit takes too (#239, #245). */
const isRoleTransitionLockSql = (value: unknown): boolean => /FOR NO KEY UPDATE/.test(rawQueryText(value));

describe('HouseholdService', () => {
  let service: HouseholdService;
  let db: MockDatabaseService;
  let abilityService: jest.Mocked<
    Pick<
      AbilityService,
      'getCurrentResourceConditions' | 'getActingUserId' | 'getCurrentAbilities' | 'getActingApiKeyId'
    >
  >;
  let permissions: jest.Mocked<Pick<PermissionsService, 'invalidateUser' | 'invalidateUsers'>>;
  let invites: jest.Mocked<
    Pick<InviteService, 'revokeOutstandingWithin' | 'revokeOutstandingToHouseholdEventsWithin' | 'emit'>
  >;
  let events: jest.Mocked<Pick<EventEmitter2, 'emit'>>;
  let quotas: jest.Mocked<Pick<QuotaService, 'emitSoftOverages' | 'take'>>;
  let compose: jest.SpyInstance;

  beforeEach(async () => {
    abilityService = {
      getCurrentResourceConditions: jest.fn().mockReturnValue([COND]),
      getActingUserId: jest.fn().mockReturnValue('user-1'),
      getCurrentAbilities: jest.fn().mockReturnValue([{ can: () => true }]),
      getActingApiKeyId: jest.fn().mockReturnValue(null),
    };
    permissions = {
      invalidateUser: jest.fn().mockResolvedValue(undefined),
      invalidateUsers: jest.fn().mockResolvedValue(undefined),
    };
    invites = {
      revokeOutstandingWithin: jest.fn().mockResolvedValue({ count: 0, events: [] }),
      revokeOutstandingToHouseholdEventsWithin: jest.fn().mockResolvedValue({ count: 0, events: [] }),
      emit: jest.fn(),
    };
    events = { emit: jest.fn().mockReturnValue(true) };
    quotas = { emitSoftOverages: jest.fn(), take: jest.fn().mockResolvedValue([]) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        HouseholdService,
        // The REAL composer, over the mocked ability service. Substituting a
        // double here would make every where-clause assertion below a test of
        // the double rather than of the merge the reads actually depend on.
        ScopeComposer,
        // The real publisher over a mocked bus, so each `events.emit`
        // assertion below is what the audit and webhook listeners receive.
        HouseholdEventPublisher,
        { provide: EventEmitter2, useValue: events },
        { provide: AbilityService, useValue: abilityService },
        { provide: PermissionsService, useValue: permissions },
        { provide: InviteService, useValue: invites },
        { provide: QuotaService, useValue: quotas },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(HouseholdService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');

    // A household's roster is a read of its own (#1837): none unless a test gives one.
    db.householdMember.findMany.mockResolvedValue([]);

    // The detail reads its household and roster in one transaction (#1837).
    unwrapTransaction(db);
  });

  afterEach(() => jest.clearAllMocks());

  /** The names published on the bus, in order. */
  const emittedNames = () => events.emit.mock.calls.map(([name]) => name);

  /** What was published under `name`. */
  const emittedUnder = (name: string): unknown => events.emit.mock.calls.find(([emitted]) => emitted === name)?.[1];

  /** Notes each name published on the bus in `order`. */
  const recordEmits = (order: string[]) =>
    events.emit.mockImplementation((name) => {
      order.push(String(name));

      return true;
    });

  /** Runs a callback transaction on `db`, noting in `order` when it commits. */
  const commitInto = (order: string[]) =>
    db.$transaction.mockImplementation((async (callback: (tx: MockDatabaseService) => Promise<unknown>) => {
      const result = await callback(db);
      order.push('commit');

      return result;
    }) as never);

  /**
   * An edit's transaction, run on `db` (#245): the scoped count admits the
   * actor, the lock finds the household live, {@link STORED} is the state read
   * under it, and the update leaves `edited`.
   */
  const arrangeEdit = (edited: object = STORED) => {
    unwrapTransaction(db);
    db.household.count.mockResolvedValue(1);
    db.$queryRaw.mockResolvedValue([{ id: 'hh-1' }] as never);
    db.household.findUniqueOrThrow.mockResolvedValue(STORED as never);
    db.household.update.mockResolvedValue(edited as never);
  };

  it('getHouseholdById → read', async () => {
    db.household.findUnique.mockResolvedValue({ id: 'hh-1', members: [] } as unknown as HouseholdWithMembers);

    await service.getHouseholdById('hh-1');

    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Household, Action.read);
    expect(db.household.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'hh-1', AND: [COND] }) }),
    );
  });

  // #665. The detail read reaches every reader of the household, a member's
  // friends included, and a read on its invites belongs to the household's
  // owners and admins, and to staff. A household's invites are listed at
  // `GET /households/:householdId/invites` under that read, and an inviter's
  // own at `GET /invites/sent`; the detail embeds none.
  it("embeds none of the household's invites", async () => {
    db.household.findUnique.mockResolvedValue({ id: 'hh-1', members: [] } as unknown as HouseholdWithMembers);

    await service.getHouseholdById('hh-1');

    const [{ include }] = db.household.findUnique.mock.calls[0] as [{ include: Record<string, unknown> }];

    expect(include).not.toHaveProperty('invites');
  });

  it("returns the household's settings to every reader of it, and only the settings it publishes (#166)", async () => {
    db.household.findUnique.mockResolvedValue({ id: 'hh-1', members: [] } as unknown as HouseholdWithMembers);

    await service.getHouseholdById('hh-1');

    const [{ include }] = db.household.findUnique.mock.calls[0] as [{ include: Record<string, unknown> }];

    // A member's client needs the invite and share policies to know whether to
    // offer an invite or a share (#810), and the game pool reach to say who
    // besides its members and guests may see the game pool (#367), so they
    // ride on the read every member already makes.
    expect(include.settings).toEqual({
      select: { memberInvitePolicy: true, memberSharePolicy: true, gamePoolReach: true },
    });
  });

  // #868. The detail roster used to select each member's excluded games beside
  // MEMBER_SELECT, and the response handed them on to every reader, guests and
  // a member's friends too. Telling them which games a member held back
  // defeats holding them back; the sample filters them in its own query.
  //
  // #1837. The roster is a read of its own, under the `HouseholdMember` read
  // ceiling, never an include on the household read.
  it('reads the detail roster with MEMBER_SELECT alone, under the member read ceiling (#1837)', async () => {
    db.household.findUnique.mockResolvedValue({ id: 'hh-1' } as unknown as HouseholdWithMembers);

    await service.getHouseholdById('hh-1');

    const [{ include }] = db.household.findUnique.mock.calls[0] as [{ include: Record<string, unknown> }];

    expect(include).not.toHaveProperty('members');
    expect(compose).toHaveBeenCalledWith(ResourceType.HouseholdMember, Action.read, { householdId: { in: ['hh-1'] } });
    expect(db.householdMember.findMany).toHaveBeenCalledWith({
      where: { householdId: { in: ['hh-1'] }, AND: [COND] },
      select: MEMBER_SELECT,
      orderBy: [...ROSTER_ORDER],
    });
  });

  // Read apart, a soft delete or a removal committed between the two reads
  // would pair the live household with a roster it no longer has (#1837).
  it('reads the detail and its roster in one repeatable-read snapshot (#1837)', async () => {
    const order: string[] = [];
    db.household.findUnique.mockImplementation((async () => {
      order.push('household');

      return { id: 'hh-1' };
    }) as never);
    db.householdMember.findMany.mockImplementation((async () => {
      order.push('roster');

      return [];
    }) as never);
    commitInto(order);

    await service.getHouseholdById('hh-1');

    expect(order).toEqual(['household', 'roster', 'commit']);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
  });

  it('serves the detail the roster its member read returns (#1837)', async () => {
    db.household.findUnique.mockResolvedValue({ id: 'hh-1' } as unknown as HouseholdWithMembers);

    const result = await service.getHouseholdById('hh-1');

    expect(result.members).toEqual([]);
  });

  it('reads the list rosters with MEMBER_SELECT, under the member read ceiling, for the page (#1837)', async () => {
    unwrapTransaction(db);
    db.household.findMany.mockResolvedValue([{ id: 'hh-1' }, { id: 'hh-2' }] as never);
    db.household.count.mockResolvedValue(2);

    await service.getHouseholdsForUser(paginationQuery({ limit: 10 }));

    const [{ include }] = db.household.findMany.mock.calls[0] as [{ include: Record<string, unknown> }];

    expect(include).not.toHaveProperty('members');
    expect(db.householdMember.findMany).toHaveBeenCalledWith({
      where: { householdId: { in: ['hh-1', 'hh-2'] }, AND: [COND] },
      select: MEMBER_SELECT,
      orderBy: [...ROSTER_ORDER],
    });
  });

  it('throws NotFound when the household does not exist (scoped read empty, probe finds nothing)', async () => {
    db.household.findUnique.mockResolvedValue(null);
    db.household.count.mockResolvedValue(0);

    await expect(service.getHouseholdById('hh-1')).rejects.toThrow(NotFoundException);
    expect(db.household.count).toHaveBeenCalledWith({ where: { id: 'hh-1', deletedAt: null } });
  });

  it('throws Forbidden when the household exists but is not visible to the actor', async () => {
    db.household.findUnique.mockResolvedValue(null);
    db.household.count.mockResolvedValue(1);

    await expect(service.getHouseholdById('hh-1')).rejects.toThrow(ForbiddenException);
  });

  /**
   * #514. `GET /households/:id` embeds a sample of up to five of each member's
   * collection entries. The sample was raw SQL that filtered only the owner
   * and the tombstone, so it asked for no ceiling and served members' Private
   * entries to everyone who could read the household. It now reads through the
   * `GameCollection` ceiling like every other collection read: a viewer sees an
   * entry in the sample only if they could read that entry by id.
   */
  describe('getHouseholdById, the member game sample', () => {
    const household = () => {
      // The roster is read apart from the household (#1837).
      db.householdMember.findMany.mockResolvedValue([
        { id: 'hm-1', householdId: 'hh-1', userId: 'member-1', user: { id: 'member-1', username: 'm1' } },
      ] as never);

      return { id: 'hh-1' } as unknown as HouseholdWithMembers;
    };

    /** A product isn't a game, so it is no game of the member's (#1573). */
    const gamesOnly = { productId: null };

    /** The games the member excluded from this household, by their membership. */
    const notExcluded = { excludedFromHouseholds: { none: { householdMemberId: 'hm-1' } } };

    const ids = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `gc-${index + 1}` }));

    /** The ids the rich fetch asked for, from its composed scope. */
    const sampledIds = () => {
      const call = compose.mock.calls.find(([, , scope]) => (scope as { id?: unknown }).id !== undefined);
      return (call?.[2] as { id: { in: string[] } }).id.in;
    };

    it("asks the composer for the member's live entries, under the GameCollection read ceiling", async () => {
      db.household.findUnique.mockResolvedValue(household());
      db.gameCollection.findMany.mockResolvedValueOnce([]);

      await service.getHouseholdById('hh-1');

      expect(compose).toHaveBeenCalledWith(ResourceType.GameCollection, Action.read, {
        userId: 'member-1',
        deletedAt: null,
      });
    });

    // The excluded games are this household's, held against the membership, so
    // they sit beside the composed clause rather than inside it. The filter
    // reads them through the entry's relation, which keeps them off the roster
    // read (#868).
    it('reads the candidate ids with the composed clause, the excluded games of this membership beside it', async () => {
      db.household.findUnique.mockResolvedValue(household());
      db.gameCollection.findMany.mockResolvedValueOnce([]);

      await service.getHouseholdById('hh-1');

      expect(db.gameCollection.findMany).toHaveBeenCalledWith({
        where: {
          AND: [
            { userId: 'member-1', deletedAt: null, AND: [COND] },
            { ...notExcluded, ...gamesOnly },
          ],
        },
        select: { id: true },
      });
    });

    it('samples five distinct entries from the visible ones, and loads only those', async () => {
      db.household.findUnique.mockResolvedValue(household());
      const visible = ids(8);
      db.gameCollection.findMany.mockResolvedValueOnce(visible as never).mockResolvedValueOnce([] as never);

      await service.getHouseholdById('hh-1');

      const sampled = sampledIds();
      expect(sampled).toHaveLength(5);
      expect(new Set(sampled).size).toBe(5);
      expect(visible.map(({ id }) => id)).toEqual(expect.arrayContaining(sampled));
    });

    // The rich fetch carries the same scope, excluded-game filter and ceiling,
    // so an entry deleted, made Private or excluded between the two reads is
    // not served from the second one.
    it('loads the sampled rows through the same scope, excluded-game filter and ceiling', async () => {
      db.household.findUnique.mockResolvedValue(household());
      db.gameCollection.findMany.mockResolvedValueOnce(ids(2) as never).mockResolvedValueOnce([
        { id: 'gc-1', platformGame: { id: 'pg-1', game: { id: 'g-1', title: 'A' } } },
        { id: 'gc-2', platformGame: { id: 'pg-2', game: { id: 'g-2', title: 'B' } } },
      ] as never);

      const result = await service.getHouseholdById('hh-1');

      expect([...sampledIds()].sort()).toEqual(['gc-1', 'gc-2']);
      expect(db.gameCollection.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              { userId: 'member-1', deletedAt: null, id: { in: sampledIds() }, AND: [COND] },
              { ...notExcluded, ...gamesOnly },
            ],
          },
        }),
      );
      expect(result.members[0].user.gameCollections).toHaveLength(2);
    });

    it('skips the rich fetch when the member has no entries the viewer may read', async () => {
      db.household.findUnique.mockResolvedValue(household());
      db.gameCollection.findMany.mockResolvedValueOnce([]);

      const result = await service.getHouseholdById('hh-1');

      expect(db.gameCollection.findMany).toHaveBeenCalledTimes(1);
      expect(result.members[0].user.gameCollections).toEqual([]);
    });
  });

  it('create attributes the owner to the acting user (no userId param)', async () => {
    db.household.create.mockResolvedValue({ id: 'hh-1', createdById: 'user-1' } as Household);

    await service.create({ name: 'Home' } as never);

    expect(abilityService.getActingUserId).toHaveBeenCalledTimes(1);
    expect(abilityService.getCurrentResourceConditions).not.toHaveBeenCalled();
    expect(db.household.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          createdBy: { connect: { id: 'user-1' } },
          // Every household has its settings row, made with it (#166).
          settings: { create: {} },
          members: {
            // Provenance is asserted, not merely `userId` (#276). Both columns are
            // nullable, so dropping either from the nested create would otherwise
            // leave this suite green while the founder became indistinguishable
            // from a fixture row.
            create: expect.objectContaining({
              userId: 'user-1',
              origin: HouseholdMembershipOrigin.Founder,
              addedById: 'user-1',
            }),
          },
        }),
      }),
    );
    // The new owner's cached ability graph is evicted so their grants resolve.
    expect(permissions.invalidateUser).toHaveBeenCalledWith('user-1');
  });

  it('create links the language tag the request names, by its canonical form', async () => {
    db.languageTag.findUnique.mockResolvedValue({ id: 'tag-en-us' } as never);
    db.household.create.mockResolvedValue({ id: 'hh-1', createdById: 'user-1' } as Household);

    await service.create({ name: 'Home', language: 'en-us' });

    expect(db.languageTag.findUnique).toHaveBeenCalledWith({ where: { tag: 'en-US' }, select: { id: true } });
    expect(db.household.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ languageTag: { connect: { id: 'tag-en-us' } } }),
      }),
    );
  });

  /**
   * Through `createOrReplay` (#252), whose own spec covers the order of its
   * lookups and which errors it rethrows. What is left here is the household's
   * part: the lookup it passes, the checks a replay skips, and the eviction it
   * still runs.
   */
  describe('create idempotency (#210, #252)', () => {
    const original = { id: 'hh-original', createdById: 'user-1', clientRequestId: 'key-1' } as Household;

    it('persists the client-supplied key on the row', async () => {
      db.household.create.mockResolvedValue({ id: 'hh-1' } as Household);

      await service.create({ name: 'Home', clientRequestId: 'key-1' });

      expect(db.household.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ clientRequestId: 'key-1' }) }),
      );
    });

    it('replays the household already under the key, before resolving its language or writing', async () => {
      // The lookup comes first, so a language tag the server no longer
      // supports cannot turn the retry of a create that succeeded into a 400.
      db.household.findUnique.mockResolvedValue(original);

      await expect(service.create({ name: 'Home', language: 'en', clientRequestId: 'key-1' })).resolves.toBe(original);

      // The lookup omits `deletedAt: null` — the keyed create semantically
      // succeeded; that row is its canonical outcome even if since deleted.
      expect(db.household.findUnique).toHaveBeenCalledWith({
        where: { createdById_clientRequestId: { createdById: 'user-1', clientRequestId: 'key-1' } },
      });
      expect(db.languageTag.findUnique).not.toHaveBeenCalled();
      expect(db.household.create).not.toHaveBeenCalled();
      // Eviction runs on replay too: heals the committed-then-crashed-before-
      // eviction window of the original request. Idempotent and cheap.
      expect(permissions.invalidateUser).toHaveBeenCalledWith('user-1');
    });

    it('replays the household a concurrent duplicate committed when the create trips the unique', async () => {
      // Both requests missed the first lookup. The P2002 carries no usable
      // `meta`, as Prisma 7 with PrismaPg raises it (#257): the row decides.
      db.household.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(original);
      db.household.create.mockRejectedValue(uniqueViolationWithoutMeta());

      await expect(service.create({ name: 'Home', clientRequestId: 'key-1' })).resolves.toBe(original);
      expect(permissions.invalidateUser).toHaveBeenCalledWith('user-1');
      // The concurrent request created it and announces it (#245).
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('returns a soft-deleted original as-is (deletedAt visible for client reconciliation)', async () => {
      const tombstoned = { id: 'hh-original', deletedAt: new Date('2026-08-01T00:00:00Z') } as Household;
      db.household.findUnique.mockResolvedValue(tombstoned);

      const result = await service.create({ name: 'Home', clientRequestId: 'key-1' });

      expect(result).toBe(tombstoned);
      expect(result.deletedAt).toEqual(new Date('2026-08-01T00:00:00Z'));
    });

    it.each([
      ['an empty string', ''],
      ['whitespace only', '   '],
    ])('treats %s as no key (in-process callers skip DTO validation)', async (_label, key) => {
      db.household.create.mockResolvedValue({ id: 'hh-1' } as Household);

      await service.create({ name: 'Home', clientRequestId: key });

      // Persisting '' would put every blank-key create by this user into one
      // shared bucket, silently replaying unrelated creates.
      expect(db.household.findUnique).not.toHaveBeenCalled();
      expect(db.household.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ clientRequestId: undefined }) }),
      );
    });

    it('trims a padded key so the DTO and in-process paths share one bucket', async () => {
      db.household.findUnique.mockResolvedValue(original);

      await expect(service.create({ name: 'Home', clientRequestId: '  key-1  ' })).resolves.toBe(original);

      expect(db.household.findUnique).toHaveBeenCalledWith({
        where: { createdById_clientRequestId: { createdById: 'user-1', clientRequestId: 'key-1' } },
      });
    });
  });

  /**
   * #245. A create is the household's first audit entry. It has no webhook:
   * no subscription can name a household before it exists.
   */
  describe('create, its domain event (#245)', () => {
    const created = {
      id: 'hh-1',
      name: 'Home',
      description: null,
      image: null,
      reach: Reach.Private,
      languageTagId: null,
      createdById: 'user-1',
      clientRequestId: 'key-1',
      deletedAt: null,
      createdAt: new Date('2026-11-19T12:00:00Z'),
      updatedAt: new Date('2026-11-19T12:00:00Z'),
    } satisfies Household;

    it('emits household.created on a fresh create (#245)', async () => {
      db.household.create.mockResolvedValue(created);
      const order: string[] = [];
      permissions.invalidateUser.mockImplementation(async () => {
        order.push('evict');
      });
      recordEmits(order);

      await service.create({ name: 'Home', clientRequestId: 'key-1' });

      expect(events.emit).toHaveBeenCalledTimes(1);
      const event = emittedUnder(HouseholdEvents.Created) as HouseholdCreatedEvent;
      expect(event).toBeInstanceOf(HouseholdCreatedEvent);
      expect(event).toMatchObject({ subject: ResourceType.Household, subjectId: 'hh-1', action: 'create' });
      // The household's own columns, and nothing of the request: not its key,
      // not who created it, which the audit entry records as its actor.
      expect(event.after).toEqual({
        id: 'hh-1',
        name: 'Home',
        description: null,
        image: null,
        reach: Reach.Private,
        languageTagId: null,
      });
      // After the owner's ability graph is evicted, so a listener acting on
      // the domain event finds the new owner's grants.
      expect(order).toEqual(['evict', HouseholdEvents.Created]);
    });

    it('emits nothing on a replayed create (#210)', async () => {
      // The original request created it, and announced it then.
      db.household.findUnique.mockResolvedValue(created);

      await expect(service.create({ name: 'Home', clientRequestId: 'key-1' })).resolves.toBe(created);

      expect(events.emit).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).toHaveBeenCalledWith('user-1');
    });
  });

  /**
   * #1931. A create takes a place in its founder's `household_count` quota, in
   * the transaction that inserts the household, so two creates can't both take
   * the last one.
   */
  describe('create, its place in the household quota (#1931)', () => {
    const created = { id: 'hh-1', createdById: 'user-1', name: 'Home' } as Household;

    it('takes one place for the founder before the insert, in its transaction, and warns after the commit', async () => {
      const order: string[] = [];
      commitInto(order);
      quotas.take.mockImplementation(async () => (order.push('take'), [OVERAGE]));
      quotas.emitSoftOverages.mockImplementation(() => void order.push('warn'));
      db.household.create.mockImplementation((async () => (order.push('insert'), created)) as never);

      await expect(service.create({ name: 'Home' })).resolves.toBe(created);

      expect(quotas.take).toHaveBeenCalledWith('household_count', 1n, { userId: 'user-1' }, db);
      expect(quotas.emitSoftOverages).toHaveBeenCalledWith([OVERAGE]);
      expect(order).toEqual(['take', 'insert', 'commit', 'warn']);
    });

    it('refuses a create at the limit, writing and publishing nothing', async () => {
      quotas.take.mockRejectedValue(quotaExceeded());

      await expect(service.create({ name: 'Home', clientRequestId: 'key-1' })).rejects.toMatchObject({
        status: Http.PaymentRequired,
        code: 'QUOTA_EXCEEDED',
      });

      expect(db.household.create).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      expect(quotas.emitSoftOverages).not.toHaveBeenCalled();
    });

    // The concurrent duplicate took the last place, so this one is refused
    // before its insert could trip the unique.
    it('replays the household a concurrent duplicate took the last place for', async () => {
      db.household.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(created);
      quotas.take.mockRejectedValue(quotaExceeded());

      await expect(service.create({ name: 'Home', clientRequestId: 'key-1' })).resolves.toBe(created);

      expect(events.emit).not.toHaveBeenCalled();
    });

    it('takes no place for a replay', async () => {
      db.household.findUnique.mockResolvedValue(created);

      await service.create({ name: 'Home', clientRequestId: 'key-1' });

      expect(quotas.take).not.toHaveBeenCalled();
      expect(quotas.emitSoftOverages).not.toHaveBeenCalled();
    });

    it('warns of nothing when it took a place and lost the insert to a concurrent duplicate', async () => {
      db.household.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(created);
      quotas.take.mockResolvedValue([OVERAGE]);
      db.household.create.mockRejectedValue(uniqueViolationWithoutMeta());

      await expect(service.create({ name: 'Home', clientRequestId: 'key-1' })).resolves.toBe(created);

      expect(quotas.emitSoftOverages).not.toHaveBeenCalled();
    });
  });

  it('updateHousehold → update', async () => {
    arrangeEdit();

    await service.updateHousehold('hh-1', { name: 'New' } as never);

    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Household, Action.update);
    expect(db.household.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'hh-1', AND: [COND] }) }),
    );
  });

  it('rejects an empty update patch', async () => {
    await expect(service.updateHousehold('hh-1', {} as never)).rejects.toThrow(BadRequestException);
  });

  describe('updateHousehold, its settings (#166)', () => {
    beforeEach(() => arrangeEdit());

    const written = () => (db.household.update.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data;

    it('writes the member invite policy under the same scoped update as the rest', async () => {
      await service.updateHousehold('hh-1', { settings: { memberInvitePolicy: MemberInvitePolicy.Direct } });

      expect(db.household.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'hh-1', AND: [COND] }) }),
      );
      // An upsert, so a household made before its settings row existed gets
      // one rather than a 403 for a row nobody can see.
      expect(written()).toEqual({
        settings: {
          upsert: {
            create: { memberInvitePolicy: MemberInvitePolicy.Direct },
            update: { memberInvitePolicy: MemberInvitePolicy.Direct },
          },
        },
      });
    });

    it('writes the member share policy beside the invite policy in the same upsert (#810)', async () => {
      await service.updateHousehold('hh-1', {
        settings: { memberInvitePolicy: MemberInvitePolicy.Off, memberSharePolicy: MemberSharePolicy.Direct },
      });

      const settings = {
        memberInvitePolicy: MemberInvitePolicy.Off,
        memberSharePolicy: MemberSharePolicy.Direct,
      };
      expect(written()).toEqual({ settings: { upsert: { create: settings, update: settings } } });
    });

    it('writes no settings when the patch names none', async () => {
      await service.updateHousehold('hh-1', { name: 'New' });

      expect(written()).not.toHaveProperty('settings');
    });

    it('answers with the settings it publishes, so the acting user sees what they wrote', async () => {
      await service.updateHousehold('hh-1', { name: 'New' });

      expect(db.household.update).toHaveBeenCalledWith(
        expect.objectContaining({
          include: { settings: { select: { memberInvitePolicy: true, memberSharePolicy: true, gamePoolReach: true } } },
        }),
      );
    });

    /**
     * #367. The game pool's reach can't be wider than the household's own: a
     * friend who can't see the household can't see its games. Judged against
     * the reach the household has once the patch lands.
     */
    describe('the game pool reach (#367)', () => {
      /** The 400 a client branches on to offer widening the household first (#367). */
      const REACH_WIDER_THAN_HOUSEHOLD = {
        status: 400,
        code: 'GAME_POOL_REACH_WIDER_THAN_HOUSEHOLD',
        response: {
          statusCode: 400,
          error: 'Bad Request',
          code: 'GAME_POOL_REACH_WIDER_THAN_HOUSEHOLD',
          message: t('errors.household.game_pool_reach_wider_than_household'),
        },
      };

      it("refuses a game pool reach wider than the household's reach (#367)", async () => {
        const attempt = service.updateHousehold('hh-1', { settings: { gamePoolReach: Reach.Friends } });

        await expect(attempt).rejects.toMatchObject(REACH_WIDER_THAN_HOUSEHOLD);

        expect(db.household.update).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
      });

      it('refuses Friends when the same patch narrows the household to Private (#367)', async () => {
        db.household.findUniqueOrThrow.mockResolvedValue({ ...STORED, reach: Reach.Friends } as never);

        const attempt = service.updateHousehold('hh-1', {
          reach: Reach.Private,
          settings: { gamePoolReach: Reach.Friends },
        });

        await expect(attempt).rejects.toMatchObject(REACH_WIDER_THAN_HOUSEHOLD);

        expect(db.household.update).not.toHaveBeenCalled();
      });

      it('accepts Friends when the same patch widens the household to Friends (#367)', async () => {
        await service.updateHousehold('hh-1', { reach: Reach.Friends, settings: { gamePoolReach: Reach.Friends } });

        expect(written()).toEqual({
          reach: Reach.Friends,
          settings: {
            upsert: { create: { gamePoolReach: Reach.Friends }, update: { gamePoolReach: Reach.Friends } },
          },
        });
      });

      // A household narrowed to Private keeps no friend in its game pool: the
      // stored Friends is lowered in the same write, so the game pool's
      // reach never outlives the household's (#367).
      it('lowers the game pool reach to Private when the household narrows to Private (#367)', async () => {
        const stored = {
          ...STORED,
          reach: Reach.Friends,
          settings: { ...STORED.settings, gamePoolReach: Reach.Friends },
        };
        db.household.findUniqueOrThrow.mockResolvedValue(stored as never);
        db.household.update.mockResolvedValue({
          ...stored,
          reach: Reach.Private,
          settings: { ...stored.settings, gamePoolReach: Reach.Private },
        } as never);

        await service.updateHousehold('hh-1', { reach: Reach.Private });

        expect(written()).toEqual({
          reach: Reach.Private,
          settings: {
            upsert: { create: { gamePoolReach: Reach.Private }, update: { gamePoolReach: Reach.Private } },
          },
        });

        const event = emittedUnder(HouseholdEvents.Updated) as HouseholdUpdatedEvent;
        expect(event.before).toEqual({ id: 'hh-1', reach: Reach.Friends, gamePoolReach: Reach.Friends });
        expect(event.after).toEqual({ id: 'hh-1', reach: Reach.Private, gamePoolReach: Reach.Private });
        expect(emittedUnder(WebhookEventType.HouseholdUpdated)).toMatchObject({
          data: { householdId: 'hh-1', changedFields: ['reach', 'gamePoolReach'] },
        });
      });

      it('leaves the game pool reach alone when the household narrows and it is already Private (#367)', async () => {
        db.household.findUniqueOrThrow.mockResolvedValue({ ...STORED, reach: Reach.Friends } as never);

        await service.updateHousehold('hh-1', { reach: Reach.Private });

        expect(written()).toEqual({ reach: Reach.Private });
      });
    });

    it.each([
      ['empty settings', { settings: {} }],
      ['settings naming nothing', { settings: { memberInvitePolicy: undefined, memberSharePolicy: undefined } }],
      ['a household field naming nothing', { name: undefined }],
    ])('rejects %s as an empty patch', async (_label, dto) => {
      await expect(service.updateHousehold('hh-1', dto)).rejects.toThrow(BadRequestException);

      expect(db.household.update).not.toHaveBeenCalled();
    });
  });

  /**
   * #245. An edit records the columns whose values it changed, before and
   * after, read under the household's lock, and its webhook names them. A
   * patch that changes nothing records nothing (#728).
   */
  describe('updateHousehold, its domain event (#245)', () => {
    beforeEach(() => arrangeEdit());

    afterEach(() => jest.restoreAllMocks());

    /** The scoped count does not admit the actor; the refusal's probe finds the household. */
    const refuseEdit = () => {
      db.household.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    };

    it('emits only the changed columns, with the household.household.updated.v1 webhook', async () => {
      db.household.update.mockResolvedValue({ ...STORED, name: 'Cabin' } as never);

      // The description is re-sent as stored: the diff, not the patch, decides.
      await service.updateHousehold('hh-1', { name: 'Cabin', description: STORED.description });

      expect(emittedNames()).toEqual([HouseholdEvents.Updated, WebhookEventType.HouseholdUpdated]);

      const event = emittedUnder(HouseholdEvents.Updated) as HouseholdUpdatedEvent;
      expect(event).toBeInstanceOf(HouseholdUpdatedEvent);
      expect(event).toMatchObject({ subject: ResourceType.Household, subjectId: 'hh-1', action: 'update' });
      expect(event.before).toEqual({ id: 'hh-1', name: 'Home' });
      expect(event.after).toEqual({ id: 'hh-1', name: 'Cabin' });

      // The names of what changed, never the values: `data` goes to a
      // subscriber's URL. No occurrenceId, so each edit is its own delivery.
      expect(emittedUnder(WebhookEventType.HouseholdUpdated)).toEqual({
        subjectId: 'hh-1',
        householdId: 'hh-1',
        data: { householdId: 'hh-1', changedFields: ['name'] },
      });
    });

    it('records a changed setting under its own name, as it does a column (#166)', async () => {
      db.household.update.mockResolvedValue({
        ...STORED,
        settings: { ...STORED.settings, memberInvitePolicy: MemberInvitePolicy.Direct },
      } as never);

      await service.updateHousehold('hh-1', { settings: { memberInvitePolicy: MemberInvitePolicy.Direct } });

      const event = emittedUnder(HouseholdEvents.Updated) as HouseholdUpdatedEvent;
      expect(event.before).toEqual({ id: 'hh-1', memberInvitePolicy: MemberInvitePolicy.Off });
      expect(event.after).toEqual({ id: 'hh-1', memberInvitePolicy: MemberInvitePolicy.Direct });
      expect(emittedUnder(WebhookEventType.HouseholdUpdated)).toMatchObject({
        data: { householdId: 'hh-1', changedFields: ['memberInvitePolicy'] },
      });
    });

    it('records every setting as changed when the household had no settings row and the patch names one (#245, #367)', async () => {
      db.household.findUniqueOrThrow.mockResolvedValue({ ...STORED, settings: null } as never);
      db.household.update.mockResolvedValue({
        ...STORED,
        settings: {
          memberInvitePolicy: MemberInvitePolicy.Direct,
          memberSharePolicy: MemberSharePolicy.Direct,
          gamePoolReach: Reach.Private,
        },
      } as never);

      await service.updateHousehold('hh-1', { settings: { memberInvitePolicy: MemberInvitePolicy.Direct } });

      // The upsert created the row with every setting, so each is new. No row
      // meant no policy, which no invite or share grant matches, so the share
      // policy's default is a change in what members may do, not a restatement
      // of what they already could. The game pool reach's default is recorded
      // because the row now holds it, though it admits no one new.
      const event = emittedUnder(HouseholdEvents.Updated) as HouseholdUpdatedEvent;
      expect(event.before).toEqual({
        id: 'hh-1',
        memberInvitePolicy: null,
        memberSharePolicy: null,
        gamePoolReach: null,
      });
      expect(event.after).toEqual({
        id: 'hh-1',
        memberInvitePolicy: MemberInvitePolicy.Direct,
        memberSharePolicy: MemberSharePolicy.Direct,
        gamePoolReach: Reach.Private,
      });
      expect(emittedUnder(WebhookEventType.HouseholdUpdated)).toMatchObject({
        data: { householdId: 'hh-1', changedFields: ['memberInvitePolicy', 'memberSharePolicy', 'gamePoolReach'] },
      });
    });

    it('emits nothing when the patch re-sends stored values (#728)', async () => {
      await service.updateHousehold('hh-1', {
        name: STORED.name,
        settings: { memberInvitePolicy: STORED.settings.memberInvitePolicy },
      });

      expect(db.household.update).toHaveBeenCalledTimes(1);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('emits nothing on a 403', async () => {
      refuseEdit();

      await expect(service.updateHousehold('hh-1', { name: 'Cabin' })).rejects.toMatchObject({
        status: Http.Forbidden,
        response: expect.objectContaining({ key: 'common.forbidden.update' }),
      });

      expect(events.emit).not.toHaveBeenCalled();
    });

    // The refusal is decided by the scoped count, before the lock, so a caller
    // who may not edit the household never holds its row. It is an outcome the
    // route is specified to produce, not a failure to log.
    it('refuses a caller the scoped count does not admit before taking the lock, and logs no error', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      refuseEdit();

      await expect(service.updateHousehold('hh-1', { name: 'Cabin' })).rejects.toThrow(ForbiddenException);

      expect(db.household.count).toHaveBeenNthCalledWith(1, { where: { id: 'hh-1', deletedAt: null, AND: [COND] } });
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.household.update).not.toHaveBeenCalled();
      expect(logged).not.toHaveBeenCalled();
    });

    // The refusal's existence probe runs on the transaction's own connection.
    // A second one from the pool, taken while the transaction holds one, lets
    // concurrent refused edits exhaust the pool and stall the API (#245).
    it('probes the existence of a household it refuses to edit on the transaction, not a second connection', async () => {
      const tx = createMockDatabaseService();
      db.$transaction.mockImplementation((async (callback: (client: MockDatabaseService) => Promise<unknown>) =>
        callback(tx)) as never);
      tx.household.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);

      await expect(service.updateHousehold('hh-1', { name: 'Cabin' })).rejects.toThrow(ForbiddenException);

      expect(tx.household.count).toHaveBeenCalledTimes(2);
      expect(tx.household.count).toHaveBeenNthCalledWith(1, { where: { id: 'hh-1', deletedAt: null, AND: [COND] } });
      expect(tx.household.count).toHaveBeenNthCalledWith(2, { where: { id: 'hh-1', deletedAt: null } });
      expect(db.household.count).not.toHaveBeenCalled();
    });

    // No existence probe runs in front of the transaction: the scoped count
    // and the refusal's probe inside it already tell an unknown household from
    // a forbidden one, and a probe would cost every edit a round trip (#245).
    it('answers 404 for an unknown household from inside the transaction, taking no lock', async () => {
      db.household.count.mockResolvedValue(0);

      await expect(service.updateHousehold('hh-1', { name: 'Cabin' })).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.not_found' }),
      });

      expect(db.household.count.mock.calls).toEqual([
        [{ where: { id: 'hh-1', deletedAt: null, AND: [COND] } }],
        [{ where: { id: 'hh-1', deletedAt: null } }],
      ]);
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.household.update).not.toHaveBeenCalled();
    });

    // The lock is the liveness check (#386): a delete that commits after the
    // scoped count leaves nothing to edit, which every route answers 404.
    it('answers 404, logging no error and emitting nothing, when a delete commits before the lock', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      db.$queryRaw.mockResolvedValue([] as never);

      await expect(service.updateHousehold('hh-1', { name: 'Cabin' })).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.not_found' }),
      });

      expect(db.household.update).not.toHaveBeenCalled();
      expect(logged).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    // The before-state is read under the lock, so it is the state the write
    // replaces even when another write to the household went first.
    it('counts, locks, reads and writes inside one transaction, in that order, and publishes after commit', async () => {
      const tx = createMockDatabaseService();
      const order: string[] = [];
      db.$transaction.mockImplementation((async (callback: (client: MockDatabaseService) => Promise<unknown>) => {
        const result = await callback(tx);
        order.push('commit');

        return result;
      }) as never);
      tx.household.count.mockImplementation((async () => (order.push('count'), 1)) as never);
      tx.$queryRaw.mockImplementation((async () => (order.push('lock'), [{ id: 'hh-1' }])) as never);
      tx.household.findUniqueOrThrow.mockImplementation((async () => (order.push('read'), STORED)) as never);
      tx.household.update.mockImplementation(
        (async () => (order.push('update'), { ...STORED, name: 'Cabin' })) as never,
      );
      recordEmits(order);

      await service.updateHousehold('hh-1', { name: 'Cabin' });

      expect(order).toEqual([
        'count',
        'lock',
        'read',
        'update',
        'commit',
        HouseholdEvents.Updated,
        WebhookEventType.HouseholdUpdated,
      ]);
      expect(tx.household.count).toHaveBeenCalledWith({ where: { id: 'hh-1', deletedAt: null, AND: [COND] } });
      expect(tx.$queryRaw.mock.calls.map(([query]) => isRoleTransitionLockSql(query))).toEqual([true]);
      expect(tx.household.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 'hh-1' },
        include: { settings: { select: { memberInvitePolicy: true, memberSharePolicy: true, gamePoolReach: true } } },
      });
      // Nothing reads outside the transaction.
      expect(db.household.count).not.toHaveBeenCalled();
      expect(db.household.update).not.toHaveBeenCalled();
    });
  });

  describe('a scoped write that matches nothing (#299)', () => {
    const missed = () =>
      new Prisma.PrismaClientKnownRequestError('no rows', {
        code: PrismaError.DependentRecordNotFound,
        clientVersion: 'test',
      });

    beforeEach(() => {
      unwrapTransaction(db);
      // An edit gets past its lock; its scoped update is what misses.
      db.$queryRaw.mockResolvedValue([{ id: 'hh-1' }] as never);
      db.household.findUniqueOrThrow.mockResolvedValue(STORED as never);
      db.household.update.mockRejectedValue(missed());
    });

    it.each([
      ['updateHousehold', () => service.updateHousehold('hh-1', { name: 'New' } as never)],
      ['deleteHousehold', () => service.deleteHousehold('hh-1')],
    ])('%s answers 404 when a delete landed before its scoped write', async (_name, act) => {
      // A delete's probe is unlocked, and an edit has none. The second of two
      // concurrent deletes passes the probe, then its scoped update re-checks
      // `deletedAt: null` against the committed row and misses: the household
      // is gone, not forbidden.
      db.household.count.mockResolvedValueOnce(1).mockResolvedValue(0);

      await expect(act()).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.not_found' }),
      });
    });

    it.each([
      ['updateHousehold', 'common.forbidden.update', () => service.updateHousehold('hh-1', { name: 'New' } as never)],
      ['deleteHousehold', 'common.forbidden.delete', () => service.deleteHousehold('hh-1')],
    ])('%s still answers 403 when the household is live', async (_name, key, act) => {
      db.household.count.mockResolvedValue(1);

      await expect(act()).rejects.toMatchObject({
        status: Http.Forbidden,
        response: expect.objectContaining({ key }),
      });
    });

    // #238. The miss is an expected refusal: a debug line records it, and
    // nothing reaches the error log.
    it.each([
      ['updateHousehold', 'Updating', () => service.updateHousehold('hh-1', { name: 'New' } as never)],
      ['deleteHousehold', 'Deleting', () => service.deleteHousehold('hh-1')],
    ])('%s logs the miss at debug, not as an error', async (_name, verb, act) => {
      const debugLog = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      const errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      db.household.count.mockResolvedValue(1);

      await expect(act()).rejects.toThrow(ForbiddenException);

      expect(debugLog).toHaveBeenCalledWith(`${verb} household with id hh-1: the scoped write matched no row`);
      expect(errorLog).not.toHaveBeenCalled();
      debugLog.mockRestore();
      errorLog.mockRestore();
    });
  });

  it('deleteHousehold soft-deletes under the delete policy, revokes outstanding invites to it and its events, and evicts member caches (#742)', async () => {
    db.household.count.mockResolvedValue(1);
    unwrapTransaction(db);
    db.household.update.mockResolvedValue({ id: 'hh-1' } as Household);
    const revoked = [{ subjectId: 'inv-1' }, { subjectId: 'inv-2' }] as unknown as InviteRevokedEvent[];
    invites.revokeOutstandingWithin.mockResolvedValue({ count: 2, events: revoked });
    const revokedToEvents = [{ subjectId: 'inv-3' }] as unknown as InviteRevokedEvent[];
    invites.revokeOutstandingToHouseholdEventsWithin.mockResolvedValue({ count: 1, events: revokedToEvents });
    db.householdMember.findMany.mockResolvedValue([{ userId: 'user-1' }, { userId: 'user-2' }] as never);

    await service.deleteHousehold('hh-1');

    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Household, Action.delete);
    // Existence probed first (excludes soft-deleted).
    expect(db.household.count).toHaveBeenCalledWith({ where: { id: 'hh-1', deletedAt: null } });
    // Soft delete (stamp deletedAt), not a hard delete, gated by the scoped where.
    expect(db.household.delete).not.toHaveBeenCalled();
    expect(db.household.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'hh-1', deletedAt: null, AND: [COND] }),
        data: expect.objectContaining({ deletedAt: expect.any(Date) }),
      }),
    );
    // Outstanding invites to the dead household are revoked through the lib,
    // inside the same transaction. `unwrapTransaction` hands the
    // service `db` as its transaction client, so that is what the lib must see.
    expect(invites.revokeOutstandingWithin).toHaveBeenCalledWith(db, { householdId: 'hh-1' });
    // So are invites to its events, which go with it (#742).
    expect(invites.revokeOutstandingToHouseholdEventsWithin).toHaveBeenCalledWith(db, 'hh-1');
    expect(db.invite.updateMany).not.toHaveBeenCalled();
    // Every member's cached ability graph is evicted (household left their surface).
    expect(permissions.invalidateUsers).toHaveBeenCalledWith(['user-1', 'user-2']);
    // The revocations are announced after the commit and the eviction, never
    // from inside the transaction.
    expect(invites.emit).toHaveBeenCalledWith([...revoked, ...revokedToEvents]);
    expect(invites.emit.mock.invocationCallOrder[0]).toBeGreaterThan(
      permissions.invalidateUsers.mock.invocationCallOrder[0],
    );
  });

  it('deleteHousehold 404s when the household does not exist (probe finds nothing)', async () => {
    db.household.count.mockResolvedValue(0);

    await expect(service.deleteHousehold('hh-1')).rejects.toThrow(NotFoundException);
    // Existence fails before any write — the transaction never runs.
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(permissions.invalidateUsers).not.toHaveBeenCalled();
  });

  it('deleteHousehold 403s when it exists but the actor may not delete it (scoped update misses)', async () => {
    db.household.count.mockResolvedValue(1);
    unwrapTransaction(db);
    db.household.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('no rows', {
        code: PrismaError.DependentRecordNotFound,
        clientVersion: 'test',
      }),
    );

    await expect(service.deleteHousehold('hh-1')).rejects.toThrow(ForbiddenException);
    // The failed update rolls the transaction back — no invalidation runs, and
    // no invite revocation is announced for a delete that did not happen.
    expect(permissions.invalidateUsers).not.toHaveBeenCalled();
    expect(invites.emit).not.toHaveBeenCalled();
  });

  // #1427. A 404 or 403 is an answer the endpoint is specified to give, not a
  // server failure, so it stays out of error-level logs. A 5xx and an
  // unexpected throw still reach them.
  describe('deleteHousehold, what it logs as an error (#1427)', () => {
    let loggedError: jest.SpyInstance;

    beforeEach(() => {
      loggedError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => loggedError.mockRestore());

    it('does not log the 404 when the probe finds nothing', async () => {
      db.household.count.mockResolvedValue(0);

      await expect(service.deleteHousehold('hh-1')).rejects.toThrow(NotFoundException);
      expect(loggedError).not.toHaveBeenCalled();
    });

    it('does not log the 403 when the scoped update misses', async () => {
      db.household.count.mockResolvedValue(1);
      unwrapTransaction(db);
      db.household.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('no rows', {
          code: PrismaError.DependentRecordNotFound,
          clientVersion: 'test',
        }),
      );

      await expect(service.deleteHousehold('hh-1')).rejects.toThrow(ForbiddenException);
      expect(loggedError).not.toHaveBeenCalled();
    });

    it.each([
      ['an unexpected throw', new Error('connection reset')],
      ['a 5xx HttpException', new InternalServerErrorException()],
    ])('logs and rethrows %s', async (_name, failure) => {
      db.household.count.mockResolvedValue(1);
      db.$transaction.mockRejectedValue(failure);

      await expect(service.deleteHousehold('hh-1')).rejects.toBe(failure);
      expect(loggedError).toHaveBeenCalledWith(
        `Error deleting household with id hh-1: ${failure.message}`,
        failure.stack,
      );
    });
  });

  describe('recovery grants on delete (#175)', () => {
    const NOW = Date.parse('2026-09-27T12:00:00Z');
    const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1_000;

    const owner = (userId: string) => ({ userId, role: { role: { name: SystemRole.HouseholdOwner } } });
    const member = (userId: string) => ({ userId, role: { role: { name: SystemRole.HouseholdMember } } });

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(NOW);
      db.household.count.mockResolvedValue(1);
      unwrapTransaction(db);
      db.household.update.mockResolvedValue({ id: 'hh-1' } as Household);
      db.permission.findFirst.mockResolvedValue({ id: 'perm-restore' } as never);
      db.householdMember.findMany.mockResolvedValue([owner('user-1'), owner('user-2'), member('user-3')] as never);
      // Every owner's key is free unless a case says otherwise, and no
      // operator denies the slug outright.
      db.userPermission.createManyAndReturn.mockResolvedValue([{ userId: 'user-1' }, { userId: 'user-2' }] as never);
      db.userPermission.count.mockResolvedValue(0);
    });

    afterEach(() => jest.restoreAllMocks());

    const grant = (userId: string) => ({
      userId,
      permissionId: 'perm-restore',
      resourceType: ResourceType.Household,
      resourceId: 'hh-1',
      grantedById: 'user-1',
      expiresAt: new Date(NOW + THIRTY_DAYS),
    });

    it('grants every owner the window when an owner deletes, and reports when it ends', async () => {
      // Every owner, not only the deleter: any owner may delete, so a co-owner
      // must not lose the household with no way back because another did.
      const result = await service.deleteHousehold('hh-1');

      expect(db.permission.findFirst).toHaveBeenCalledWith({
        where: { slug: 'update:household:restore', retiredAt: null },
        select: { id: true },
      });
      // One statement for every owner, and never one that rewrites a row.
      expect(db.userPermission.createManyAndReturn).toHaveBeenCalledTimes(1);
      expect(db.userPermission.createManyAndReturn).toHaveBeenCalledWith({
        data: [grant('user-1'), grant('user-2')],
        skipDuplicates: true,
        select: { userId: true },
      });
      expect(db.userPermission.upsert).not.toHaveBeenCalled();
      expect(db.userPermission.updateMany).not.toHaveBeenCalled();

      expect(result).toEqual({ household: { id: 'hh-1' }, restorableUntil: new Date(NOW + THIRTY_DAYS) });
      // Owners are members, so the eviction that already runs picks their
      // grants up; nothing is evicted twice.
      expect(permissions.invalidateUsers).toHaveBeenCalledWith(['user-1', 'user-2', 'user-3']);
    });

    it('offers no undo when the deleter’s key already held a row, which it leaves as the operator set it', async () => {
      // A denial, or a grant with its own expiry: either way this delete
      // created nothing for the deleter, so it has no window of its own to
      // report, and the row is not re-dated or re-attributed.
      db.userPermission.createManyAndReturn.mockResolvedValue([{ userId: 'user-2' }] as never);

      const result = await service.deleteHousehold('hh-1');

      expect(result.restorableUntil).toBeNull();
      expect(db.userPermission.upsert).not.toHaveBeenCalled();
      expect(db.userPermission.updateMany).not.toHaveBeenCalled();
      // Nothing to ask about a denial elsewhere: the answer is already no.
      expect(db.userPermission.count).not.toHaveBeenCalled();
    });

    it('offers no undo while an operator denies the deleter the slug on every household', async () => {
      // The loader applies denials after grants, so an unpinned denial beats
      // the pinned grant and the restore would 404. The grant is still
      // written: it counts if the denial is lifted inside the window.
      db.userPermission.count.mockResolvedValue(1);

      const result = await service.deleteHousehold('hh-1');

      expect(db.userPermission.count).toHaveBeenCalledWith({
        where: {
          permissionId: 'perm-restore',
          resourceType: ResourceType.Household,
          userId: 'user-1',
          resourceId: null,
          inverted: true,
          // An expired denial is one the loader has already dropped.
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date(NOW) } }],
        },
      });
      expect(db.userPermission.createManyAndReturn).toHaveBeenCalledWith(
        expect.objectContaining({ data: [grant('user-1'), grant('user-2')] }),
      );
      expect(result.restorableUntil).toBeNull();
      // The grants were created, so the audit entry still lists them (#245).
      expect((emittedUnder(HouseholdEvents.Deleted) as HouseholdDeletedEvent).before.restoreWindowUserIds).toEqual([
        'user-1',
        'user-2',
      ]);
    });

    it('grants nothing when the deleter is not an owner, so staff moderation is not undoable by owners', async () => {
      // `delete:household:administer` reaches a household its holder owns no
      // part of. Handing its owners a grant would let them reverse moderation;
      // staff restore through their own slug instead.
      abilityService.getActingUserId.mockReturnValue('staff-1');

      const result = await service.deleteHousehold('hh-1');

      expect(db.permission.findFirst).not.toHaveBeenCalled();
      expect(db.userPermission.createManyAndReturn).not.toHaveBeenCalled();
      expect(result.restorableUntil).toBeNull();
    });

    it('grants nothing to an actor with no user behind it, and still deletes', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('common.forbidden.access'));
      });

      const result = await service.deleteHousehold('hh-1');

      expect(db.household.update).toHaveBeenCalled();
      expect(db.userPermission.createManyAndReturn).not.toHaveBeenCalled();
      expect(result.restorableUntil).toBeNull();
    });

    it('refuses the delete rather than commit one nobody can undo, when the slug is not provisioned', async () => {
      db.permission.findFirst.mockResolvedValue(null);

      await expect(service.deleteHousehold('hh-1')).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(permissions.invalidateUsers).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    /**
     * #245. The delete's audit entry names the household and the owners it
     * gave a restore window. Its webhook carries the household's id alone.
     */
    describe('its domain event (#245)', () => {
      beforeEach(() => {
        db.household.update.mockResolvedValue({ id: 'hh-1', name: 'Home' } as Household);
      });

      const deleted = () => emittedUnder(HouseholdEvents.Deleted) as HouseholdDeletedEvent;

      it('records the owners given a restore window', async () => {
        const order: string[] = [];
        commitInto(order);
        invites.emit.mockImplementation(() => {
          order.push('invites');
        });
        recordEmits(order);

        await service.deleteHousehold('hh-1');

        expect(deleted()).toBeInstanceOf(HouseholdDeletedEvent);
        expect(deleted()).toMatchObject({ subject: ResourceType.Household, subjectId: 'hh-1', action: 'delete' });
        expect(deleted().before).toEqual({ id: 'hh-1', name: 'Home', restoreWindowUserIds: ['user-1', 'user-2'] });
        // Ids only: no name, and no owners.
        expect(emittedUnder(WebhookEventType.HouseholdDeleted)).toEqual({
          subjectId: 'hh-1',
          householdId: 'hh-1',
          data: { householdId: 'hh-1' },
        });
        // After commit, and after the invites the delete revoked.
        expect(order).toEqual(['commit', 'invites', HouseholdEvents.Deleted, WebhookEventType.HouseholdDeleted]);
      });

      it('records only the windows this delete opened, not a row an operator already set', async () => {
        db.userPermission.createManyAndReturn.mockResolvedValue([{ userId: 'user-2' }] as never);

        await service.deleteHousehold('hh-1');

        expect(deleted().before.restoreWindowUserIds).toEqual(['user-2']);
      });

      it('records no restore window for a staff delete', async () => {
        abilityService.getActingUserId.mockReturnValue('staff-1');

        await service.deleteHousehold('hh-1');

        expect(deleted().before).toEqual({ id: 'hh-1', name: 'Home', restoreWindowUserIds: [] });
        expect(emittedNames()).toEqual([HouseholdEvents.Deleted, WebhookEventType.HouseholdDeleted]);
      });

      it('emits nothing on a 403', async () => {
        db.household.update.mockRejectedValue(
          new Prisma.PrismaClientKnownRequestError('no rows', {
            code: PrismaError.DependentRecordNotFound,
            clientVersion: 'test',
          }),
        );

        await expect(service.deleteHousehold('hh-1')).rejects.toThrow(ForbiddenException);

        expect(events.emit).not.toHaveBeenCalled();
      });
    });
  });

  describe('restoreHousehold (#175)', () => {
    const DELETED_AT = new Date('2026-11-01T09:00:00Z');

    /** The household's restore window grants, as the restore revokes them. */
    const windowGrants = {
      resourceType: ResourceType.Household,
      resourceId: 'hh-1',
      permission: { slug: 'update:household:restore' },
      OR: [{ inverted: null }, { inverted: false }],
    };

    /**
     * The same grants, less the ones that lapsed or are of a retired
     * permission: neither is a restore window, as `restoreWindows` and the
     * ability loader count them.
     */
    const openWindowGrants = {
      AND: [
        windowGrants,
        { permission: { retiredAt: null } },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] },
      ],
    };

    beforeEach(() => {
      unwrapTransaction(db);
      db.$queryRaw.mockResolvedValue([{ deleted_at: DELETED_AT }] as never);
      // The actor may restore it, and somebody else created it.
      db.household.findFirst.mockResolvedValue({ createdById: 'founder-1' } as Household);
      db.household.update.mockResolvedValue({ id: 'hh-1', deletedAt: null } as Household);
      db.userPermission.findMany.mockResolvedValue([{ userId: 'user-1' }, { userId: 'user-2' }] as never);
      db.userPermission.deleteMany.mockResolvedValue({ count: 2 } as never);
      db.householdMember.findMany.mockResolvedValue([{ userId: 'user-1' }, { userId: 'user-2' }] as never);
    });

    // A lapsed grant, or one of a retired permission, is no restore window, so
    // the audit entry does not list it as one, though the revocation still
    // clears the row.
    it('lists only the restore windows still open, though it revokes lapsed and retired grants too (#245)', async () => {
      await service.restoreHousehold('hh-1');

      expect(db.userPermission.findMany).toHaveBeenCalledWith({ where: openWindowGrants, select: { userId: true } });
      expect(db.userPermission.deleteMany).toHaveBeenCalledWith({ where: windowGrants });
    });

    // #245. The audit entry records when the household was deleted and the
    // restore windows the restore ends. The webhook carries the household's
    // id alone.
    it('records the restore windows it ends', async () => {
      await service.restoreHousehold('hh-1');

      expect(emittedNames()).toEqual([HouseholdEvents.Restored, WebhookEventType.HouseholdRestored]);

      const event = emittedUnder(HouseholdEvents.Restored) as HouseholdRestoredEvent;
      expect(event).toBeInstanceOf(HouseholdRestoredEvent);
      expect(event).toMatchObject({ subject: ResourceType.Household, subjectId: 'hh-1', action: 'update' });
      expect(event.before).toEqual({ id: 'hh-1', deletedAt: DELETED_AT, restoreWindowUserIds: ['user-1', 'user-2'] });
      expect(event.after).toEqual({ id: 'hh-1', deletedAt: null, restoreWindowUserIds: [] });

      expect(emittedUnder(WebhookEventType.HouseholdRestored)).toEqual({
        subjectId: 'hh-1',
        householdId: 'hh-1',
        data: { householdId: 'hh-1' },
      });
    });

    // Each is read inside the transaction, before the write that clears it.
    // Published after commit and the eviction.
    it('reads the tombstone and the windows before the writes that clear them, and publishes after commit', async () => {
      const order: string[] = [];
      commitInto(order);
      db.$queryRaw.mockImplementation(
        (async () => (order.push('lock tombstone'), [{ deleted_at: DELETED_AT }])) as never,
      );
      db.household.update.mockImplementation(
        (async () => (order.push('restore'), { id: 'hh-1', deletedAt: null })) as never,
      );
      db.userPermission.findMany.mockImplementation(
        (async () => (order.push('read windows'), [{ userId: 'user-1' }])) as never,
      );
      db.userPermission.deleteMany.mockImplementation((async () => (order.push('end windows'), { count: 1 })) as never);
      permissions.invalidateUsers.mockImplementation(async () => {
        order.push('evict');
      });
      recordEmits(order);

      await service.restoreHousehold('hh-1');

      expect(db.userPermission.findMany).toHaveBeenCalledWith({ where: openWindowGrants, select: { userId: true } });
      expect(order).toEqual([
        'lock tombstone',
        'restore',
        'read windows',
        'end windows',
        'commit',
        'evict',
        HouseholdEvents.Restored,
        WebhookEventType.HouseholdRestored,
      ]);
    });

    // #245. Read without the lock, the tombstone could come from an earlier
    // delete than the one the update clears: a concurrent restore commits,
    // the household is deleted again, and this restore's update matches the
    // new tombstone. Locked, the update clears the tombstone the event records.
    it("reads the tombstone under the household's row lock, matching only a deleted household", async () => {
      await service.restoreHousehold('hh-1');

      expect(db.$queryRaw).toHaveBeenCalledTimes(1);
      const sql = rawQueryText(db.$queryRaw.mock.calls[0]?.[0]);
      expect(sql).toMatch(/FOR NO KEY UPDATE/);
      expect(sql).toMatch(/deleted_at IS NOT NULL/);
      expect(db.household.findUnique).not.toHaveBeenCalled();
    });

    it.each([
      ['409 when the household is live and the actor can read it', 1, Http.Conflict, 'errors.household.not_deleted'],
      ['404 when nothing live is readable', 0, Http.NotFound, 'errors.household.not_found'],
    ])(
      'answers %s when the lock finds no tombstone, attempting no write and logging no error',
      async (_label, readable, status, key) => {
        const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        db.$queryRaw.mockResolvedValue([] as never);
        db.household.count.mockResolvedValue(readable);

        await expect(service.restoreHousehold('hh-1')).rejects.toMatchObject({
          status,
          response: expect.objectContaining({ key }),
        });

        expect(db.household.update).not.toHaveBeenCalled();
        expect(db.userPermission.deleteMany).not.toHaveBeenCalled();
        expect(permissions.invalidateUsers).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
        expect(logged).not.toHaveBeenCalled();
        logged.mockRestore();
      },
    );

    it('emits nothing on a miss', async () => {
      db.household.findFirst.mockResolvedValue(null);
      db.household.count.mockResolvedValue(0);

      await expect(service.restoreHousehold('hh-1')).rejects.toThrow(NotFoundException);

      expect(events.emit).not.toHaveBeenCalled();
    });

    // #238. A miss is an expected refusal: a debug line records it, and
    // nothing reaches the error log.
    it('logs a miss at debug, not as an error', async () => {
      const debugLog = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      const errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      db.household.findFirst.mockResolvedValue(null);
      db.household.count.mockResolvedValue(0);

      await expect(service.restoreHousehold('hh-1')).rejects.toThrow(NotFoundException);

      expect(debugLog).toHaveBeenCalledWith('Restoring household with id hh-1: the scoped write matched no row');
      expect(errorLog).not.toHaveBeenCalled();
      debugLog.mockRestore();
      errorLog.mockRestore();
    });

    it('clears the tombstone under the update scope, matching only a deleted household', async () => {
      const household = await service.restoreHousehold('hh-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Household, Action.update);
      expect(db.household.update).toHaveBeenCalledWith({
        where: { id: 'hh-1', deletedAt: { not: null }, AND: [COND] },
        data: { deletedAt: null },
      });
      expect(household).toEqual({ id: 'hh-1', deletedAt: null });
    });

    it('revokes every recovery grant for the household, whoever restores it, and no denial', async () => {
      await service.restoreHousehold('hh-1');

      expect(db.userPermission.deleteMany).toHaveBeenCalledWith({ where: windowGrants });
    });

    it('evicts every member, whose household grants all come back', async () => {
      await service.restoreHousehold('hh-1');

      expect(db.householdMember.findMany).toHaveBeenCalledWith({
        where: { householdId: 'hh-1' },
        select: { userId: true },
      });
      expect(permissions.invalidateUsers).toHaveBeenCalledWith(['user-1', 'user-2']);
    });

    it('answers 404 when there is nothing this actor may restore and nothing live it may read', async () => {
      // An unknown id, a lapsed or absent grant, a plain member, a stranger:
      // all the same answer, so none of them learns more than another.
      db.household.findFirst.mockResolvedValue(null);
      db.household.count.mockResolvedValue(0);

      await expect(service.restoreHousehold('hh-1')).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.not_found' }),
      });

      expect(db.household.count).toHaveBeenCalledWith({
        where: { id: 'hh-1', deletedAt: null, AND: [COND] },
      });
      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Household, Action.read);
      expect(db.userPermission.deleteMany).not.toHaveBeenCalled();
      expect(permissions.invalidateUsers).not.toHaveBeenCalled();
    });

    it('answers 409 when the household is live and the actor can read it', async () => {
      // An offline retry of a restore that already landed, or a co-owner who
      // got there first. Read-scoped, so a stranger gets the 404 above.
      db.household.findFirst.mockResolvedValue(null);
      db.household.count.mockResolvedValue(1);

      await expect(service.restoreHousehold('hh-1')).rejects.toMatchObject({
        status: Http.Conflict,
        response: expect.objectContaining({ key: 'errors.household.not_deleted' }),
      });
      expect(permissions.invalidateUsers).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    /**
     * #1931. A restore brings a household back into its founder's count. The
     * founder's own restore takes the place, so a user can't delete, create
     * and restore their way past the limit. Anyone else's goes through: the
     * founder's limit is no reason to keep a household from its other owners.
     */
    describe('its place in the household quota (#1931)', () => {
      const createdBy = (createdById: string) => db.household.findFirst.mockResolvedValue({ createdById } as Household);

      it("takes a place for the founder's own restore, after the lock and before the write, and warns after the commit", async () => {
        createdBy('user-1');
        const order: string[] = [];
        commitInto(order);
        db.$queryRaw.mockImplementation((async () => (order.push('lock'), [{ deleted_at: DELETED_AT }])) as never);
        quotas.take.mockImplementation(async () => (order.push('take'), [OVERAGE]));
        quotas.emitSoftOverages.mockImplementation(() => void order.push('warn'));
        db.household.update.mockImplementation((async () => (order.push('restore'), { id: 'hh-1' })) as never);

        await service.restoreHousehold('hh-1');

        expect(quotas.take).toHaveBeenCalledWith('household_count', 1n, { userId: 'user-1' }, db);
        expect(quotas.emitSoftOverages).toHaveBeenCalledWith([OVERAGE]);
        expect(order).toEqual(['lock', 'take', 'restore', 'commit', 'warn']);
      });

      it("refuses the founder's restore at the limit, keeping the household deleted and its windows", async () => {
        const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        createdBy('user-1');
        quotas.take.mockRejectedValue(quotaExceeded());

        await expect(service.restoreHousehold('hh-1')).rejects.toMatchObject({
          status: Http.PaymentRequired,
          code: 'QUOTA_EXCEEDED',
        });

        expect(db.household.update).not.toHaveBeenCalled();
        expect(db.userPermission.deleteMany).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
        expect(logged).not.toHaveBeenCalled();
        logged.mockRestore();
      });

      it("takes nothing for another user's restore", async () => {
        createdBy('founder-1');

        await service.restoreHousehold('hh-1');

        expect(quotas.take).not.toHaveBeenCalled();
        expect(db.household.update).toHaveBeenCalledTimes(1);
      });

      it('takes nothing for an actor with no user behind it, and still restores', async () => {
        createdBy('founder-1');
        abilityService.getActingUserId.mockImplementation(() => {
          throw new ForbiddenException();
        });

        await service.restoreHousehold('hh-1');

        expect(quotas.take).not.toHaveBeenCalled();
        expect(db.household.update).toHaveBeenCalledTimes(1);
      });

      // Asked under the write's own conditions, so a founder who may no longer
      // restore the household learns that, not that they are at their limit.
      it('answers 404, asking no quota, when the actor may not restore it', async () => {
        db.household.findFirst.mockResolvedValue(null);
        db.household.count.mockResolvedValue(0);
        quotas.take.mockRejectedValue(quotaExceeded());

        await expect(service.restoreHousehold('hh-1')).rejects.toMatchObject({
          status: Http.NotFound,
          response: expect.objectContaining({ key: 'errors.household.not_found' }),
        });

        expect(db.household.findFirst).toHaveBeenCalledWith({
          where: { id: 'hh-1', deletedAt: { not: null }, AND: [COND] },
          select: { createdById: true },
        });
        expect(quotas.take).not.toHaveBeenCalled();
        expect(db.household.update).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
      });
    });

    // The read that admits the actor and the write are two statements, so what
    // the conditions reach can change between them.
    it('answers a write that matches nothing after the read did as it answers a miss', async () => {
      db.household.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('no rows', {
          code: PrismaError.DependentRecordNotFound,
          clientVersion: 'test',
        }),
      );
      db.household.count.mockResolvedValue(0);

      await expect(service.restoreHousehold('hh-1')).rejects.toThrow(NotFoundException);

      expect(events.emit).not.toHaveBeenCalled();
    });

    it('rethrows a failure that is not a scoped miss', async () => {
      const failure = new Error('connection reset');
      db.household.update.mockRejectedValue(failure);

      await expect(service.restoreHousehold('hh-1')).rejects.toBe(failure);
      expect(db.household.count).not.toHaveBeenCalled();
    });
  });

  /**
   * #417. The `paginated()` guard reads a CLS registry keyed per resource type
   * per REQUEST, not per call: a read that reaches the database on its ceiling
   * alone records nothing, and the envelope built over it throws
   * `ListScopeNotComposedError`. A regression that stops this read composing
   * its scope therefore answers 500 rather than merely returning too much,
   * which is why the first test pins the composer call itself.
   */
  describe('getHouseholdsForUser, as a converted household list', () => {
    const read = (subject: HouseholdService, query = paginationQuery({ limit: 10 })) =>
      subject.getHouseholdsForUser(query);

    beforeEach(() => {
      unwrapTransaction(db);
      db.household.findMany.mockResolvedValue([]);
      db.household.count.mockResolvedValue(0);
    });

    it('asks the composer for its where clause, declaring its own scope', async () => {
      await read(service);

      expect(compose).toHaveBeenCalledWith(ResourceType.Household, Action.read, {
        deletedAt: null,
        members: { some: { userId: 'user-1' } },
      });
    });

    // Asking is not enough — the query has to use the answer. The ceiling is
    // still ANDed in, but it clips the declared scope rather than supplying
    // it. Before #417 it WAS the scope of `getHouseholdsForUser`, so one route
    // returned a plain user their memberships, a friend those friends'
    // `Friends`-visible households as well, and staff every household on the
    // server, with `pagination.total` scoped the same way so a client could
    // not tell which contract it had been given.
    //
    // The other two halves stay as well. `deletedAt: null`, because a soft
    // delete keeps the household's member rows, so the membership clause alone
    // still matches a dead household. The ceiling, because for an `apiKey`
    // actor it carries the key ∩ owner floor, and dropping it would widen a
    // narrow key to the owner's whole membership list.
    it('queries with the composed clause, the ceiling clipping its scope rather than supplying it', async () => {
      await read(service);

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Household, Action.read);
      expect(db.household.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ deletedAt: null, members: { some: { userId: 'user-1' } }, AND: [COND] }),
        }),
      );
    });

    // #230: `total` is only trustworthy against the rows because both come
    // from one snapshot, and nothing in the read itself enforces that — the
    // mock resolves the operation array at any isolation level, so a
    // regression to the Prisma default would be invisible without pinning it
    // here.
    // Interactive, because the rosters' read needs the page's ids (#1837).
    it('reads the rows, the count and the rosters in one REPEATABLE READ transaction', async () => {
      await read(service);

      const [operations, options] = db.$transaction.mock.calls[0] as unknown as [unknown, unknown];
      expect(operations).toEqual(expect.any(Function));
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    });

    // The count must see the membership clause too, or `total` describes a
    // different population than the rows and the client pages through a number
    // that was never true for it.
    it('counts over the same where clause as the rows', async () => {
      await read(service);

      const [findManyArgs] = db.household.findMany.mock.calls[0] as [{ where: unknown }];
      expect(db.household.count).toHaveBeenCalledWith({ where: findManyArgs.where });
    });

    // A page boundary needs a total order; `createdAt` alone lets rows created
    // in one transaction share a key and drift between requests.
    it('orders totally, so tied rows cannot swap across a page boundary', async () => {
      await read(service);

      expect(db.household.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      );
    });

    it('applies the requested page window', async () => {
      await read(service, paginationQuery({ page: 3, limit: 10 }));

      expect(db.household.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 20, take: 10 }));
    });

    // PROVISIONAL (#417). A first-person scope has no meaning for an actor
    // with no user behind it, and the rejection must stay a rejection: an empty
    // page tells a client its memberships were removed, which is a different
    // and much more damaging claim than "you cannot ask this". #417 made this
    // a real behaviour change — those actors previously received whatever
    // their ceiling admitted. #395 revisits it.
    it('refuses an actor kind with no user behind it rather than answering an empty page', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      await expect(read(service)).rejects.toThrow(ForbiddenException);
      expect(db.household.findMany).not.toHaveBeenCalled();
    });

    // `getActingUserId` phrases its rejection as being about user-attributed
    // WRITES. Accurate for its usual callers, wrong on a GET — a caller told
    // they "cannot perform writes" by a list endpoint looks for a bug that is
    // not there.
    //
    // Both refusals are `t()` markers, translated only at the edge, so this
    // pins the key the caller receives: the read's own, not the write-flavoured
    // one passed through.
    it('does not answer a read with a message about writes', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      const rejection: unknown = await read(service).catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.access'));
    });

    // A MISSING actor is not a denied one: `getActingUserId` throws a plain
    // Error when nothing primed the context, which is a programmer error and
    // must stay a 500 rather than being laundered into a 403.
    it('lets an unprimed context through as the programmer error it is', async () => {
      const unprimed = new Error('getActingUserId called with no actor in context');
      abilityService.getActingUserId.mockImplementation(() => {
        throw unprimed;
      });

      await expect(read(service)).rejects.toThrow(unprimed);
      await expect(read(service)).rejects.not.toThrow(ForbiddenException);
    });

    it('surfaces the empty-conditions Forbidden backstop', async () => {
      abilityService.getCurrentResourceConditions.mockImplementation(() => {
        throw new ForbiddenException();
      });

      await expect(read(service)).rejects.toThrow(ForbiddenException);
    });
  });

  /**
   * #542. The undo `DELETE` offered, found again: the deleted households the
   * acting user holds a restore window for. The list has to answer the
   * question the restore route answers, so its rows are clipped by the same
   * `update` ceiling the restore write uses, where denials and key scopes
   * already apply.
   */
  // #485. Another user's households: the target's memberships, clipped by the
  // actor's read ceiling, so a stranger gets an empty page rather than a 403.
  describe('getHouseholdsOfUser (#485)', () => {
    /** The target's memberships, while their profile is open to the acting user (#1909). */
    const MEMBERSHIPS = { userId: 'user-2', user: { is: showsProfileTo('user-1') } };

    beforeEach(() => {
      unwrapTransaction(db);
      db.household.findMany.mockResolvedValue([]);
      db.household.count.mockResolvedValue(0);
    });

    // A membership is a roster row read from the other end, so it takes the
    // member read ceiling (#1837). Under the Household ceiling alone, a key
    // that may read households but not their members would learn a roster one
    // user at a time.
    it("reads the target's memberships under the member read ceiling", async () => {
      await service.getHouseholdsOfUser('user-2', paginationQuery({ limit: 10 }));

      expect(compose).toHaveBeenCalledWith(ResourceType.HouseholdMember, Action.read, MEMBERSHIPS);
      expect(db.householdMember.findMany).toHaveBeenNthCalledWith(1, {
        where: { ...MEMBERSHIPS, AND: [COND] },
        select: { householdId: true },
      });
    });

    it('pages the live households of those memberships under the Household read ceiling', async () => {
      db.householdMember.findMany.mockResolvedValueOnce([{ householdId: 'hh-1' }, { householdId: 'hh-2' }] as never);

      await service.getHouseholdsOfUser('user-2', paginationQuery({ limit: 10 }));

      const scope = { deletedAt: null, id: { in: ['hh-1', 'hh-2'] } };
      expect(compose).toHaveBeenCalledWith(ResourceType.Household, Action.read, scope);
      const where = { ...scope, AND: [COND] };
      expect(db.household.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(db.household.count).toHaveBeenCalledWith({ where });
    });

    it('reads the memberships in the same REPEATABLE READ transaction as the page', async () => {
      await service.getHouseholdsOfUser('user-2', paginationQuery({ limit: 10 }));

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect((db.$transaction.mock.calls[0] as unknown[])[1]).toEqual({
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      });
    });

    // The target is named by the path, not by the actor: a plugin or system
    // actor names a user as well as anyone, so nothing refuses it here.
    it('answers an actor with no user, to whom only a Public profile is open (#1909)', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException();
      });

      await service.getHouseholdsOfUser('user-2', paginationQuery({ limit: 10 }));

      expect(compose).toHaveBeenCalledWith(ResourceType.HouseholdMember, Action.read, {
        ...MEMBERSHIPS,
        user: { is: showsProfileTo(null) },
      });
    });

    it("reads each row's roster under the member read ceiling", async () => {
      db.household.findMany.mockResolvedValue([{ id: 'hh-1' }] as never);
      db.household.count.mockResolvedValue(1);

      const page = await service.getHouseholdsOfUser('user-2', paginationQuery({ limit: 10 }));

      expect(db.householdMember.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { householdId: { in: ['hh-1'] }, AND: [COND] } }),
      );
      expect(page).toEqual({ rows: [{ id: 'hh-1', members: [] }], total: 1 });
    });
  });

  describe('getRestorableHouseholdsForUser (#542)', () => {
    const READ_CEILING = { id: 'read-ceiling' };
    const UPDATE_CEILING = { id: 'update-ceiling' };
    const UNTIL = new Date('2026-11-15T12:00:00Z');

    // A client of its own, so a read that skips the transaction lands on `db`
    // and shows.
    let tx: MockDatabaseService;

    const read = (subject: HouseholdService, query = paginationQuery({ limit: 10 })) =>
      subject.getRestorableHouseholdsForUser(query);

    beforeEach(() => {
      tx = createMockDatabaseService();
      db.$transaction.mockImplementation((callback) => callback(tx));

      abilityService.getCurrentResourceConditions.mockImplementation((_type, action) =>
        action === Action.update ? [UPDATE_CEILING] : [READ_CEILING],
      );
      tx.userPermission.findMany.mockResolvedValue([
        { resourceId: 'hh-1', expiresAt: UNTIL },
        { resourceId: 'hh-2', expiresAt: null },
      ] as never);
      tx.household.findMany.mockResolvedValue([]);
      tx.household.count.mockResolvedValue(0);
      tx.householdMember.findMany.mockResolvedValue([]);
    });

    it('reads the acting user’s live grants of the restore permission, each pinned to a household', async () => {
      await read(service);

      expect(tx.userPermission.findMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-1',
          resourceType: ResourceType.Household,
          resourceId: { not: null },
          permission: { slug: 'update:household:restore', retiredAt: null },
          AND: [
            { OR: [{ inverted: null }, { inverted: false }] },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] },
          ],
        },
        select: { resourceId: true, expiresAt: true },
      });
    });

    // The `read` composition is what the envelope's guard checks for; the
    // `update` one is the ceiling the restore write is scoped by. Either alone
    // is wrong: `update` alone fails the guard, and `read` alone lists a
    // household the actor was denied the restore of.
    it('composes one scope twice, under read and under update', async () => {
      await read(service);

      const scope = { deletedAt: { not: null }, id: { in: ['hh-1', 'hh-2'] } };
      expect(compose.mock.calls.filter(([type]) => type === ResourceType.Household)).toHaveLength(2);
      expect(compose).toHaveBeenCalledWith(ResourceType.Household, Action.read, scope);
      expect(compose).toHaveBeenCalledWith(ResourceType.Household, Action.update, scope);
    });

    // Both in the top-level `where`, where the CASL extension finds a deny-all
    // from either ceiling and denies the whole query.
    it('queries with both compositions ANDed, and counts over the same where', async () => {
      await read(service);

      const scope = { deletedAt: { not: null }, id: { in: ['hh-1', 'hh-2'] } };
      const where = {
        AND: [
          { ...scope, AND: [READ_CEILING] },
          { ...scope, AND: [UPDATE_CEILING] },
        ],
      };

      expect(tx.household.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(tx.household.count).toHaveBeenCalledWith({ where });
    });

    it('pages the same way as the household list', async () => {
      await read(service, paginationQuery({ page: 2, limit: 10 }));

      expect(tx.household.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: 10,
          take: 10,
        }),
      );
    });

    // Read apart, staff restoring the household and deleting it again in
    // between would pair the new deletion with the window the restore revoked.
    // The mock runs the callback at any isolation level, so the level is pinned
    // here, and each read has to go through the transaction's client.
    it('reads the grants, the rows and the count in one REPEATABLE READ transaction', async () => {
      await read(service);

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      });

      expect(tx.userPermission.findMany).toHaveBeenCalledTimes(1);
      expect(tx.household.findMany).toHaveBeenCalledTimes(1);
      expect(tx.household.count).toHaveBeenCalledTimes(1);
      expect(db.userPermission.findMany).not.toHaveBeenCalled();
      expect(db.household.findMany).not.toHaveBeenCalled();
      expect(db.household.count).not.toHaveBeenCalled();
    });

    // A grant with no end date is restorable for as long as it stands, so its
    // row says so with `null`. DELETE's `null` means something else: that the
    // delete opened no window.
    // A deleted household's roles no longer render, so the member ceiling
    // matches none of its members; the `read` composition is what entitles the
    // owner to its roster as it stood at the delete (#542, #1837).
    it('reads the rows’ rosters with no member ceiling', async () => {
      tx.household.findMany.mockResolvedValue([{ id: 'hh-2' }, { id: 'hh-1' }] as never);
      tx.household.count.mockResolvedValue(2);

      await read(service);

      expect(compose).not.toHaveBeenCalledWith(ResourceType.HouseholdMember, expect.anything(), expect.anything());
      expect(tx.householdMember.findMany).toHaveBeenCalledWith({
        where: { householdId: { in: ['hh-2', 'hh-1'] } },
        select: MEMBER_SELECT,
        orderBy: [...ROSTER_ORDER],
      });
    });

    // The member ceiling can't be composed per row here, but an actor with no
    // member read at all, such as a key limited to households, gets no roster,
    // as on the live routes (#1837).
    it('reads no roster for an actor that may not read household members', async () => {
      abilityService.getCurrentAbilities.mockReturnValue([
        { can: (_action: Action, type: ResourceType) => type !== ResourceType.HouseholdMember },
      ] as never);
      tx.household.findMany.mockResolvedValue([{ id: 'hh-1' }] as never);
      tx.household.count.mockResolvedValue(1);

      const page = await read(service);

      expect(tx.householdMember.findMany).not.toHaveBeenCalled();
      expect(page.rows).toEqual([{ id: 'hh-1', members: [], restorableUntil: UNTIL }]);
    });

    // The member read above is type-level, so a key limited to friends'
    // rosters passes it. A key's scopes narrow its owner, so it gets the
    // deleted roster only with the roster slug itself, unpinned (#1837).
    it('reads the roster for an API key holding the roster scope unpinned', async () => {
      abilityService.getActingApiKeyId.mockReturnValue('key-1');
      tx.apiKeyScope.findFirst.mockResolvedValue({ id: 'scope-1' } as never);
      tx.household.findMany.mockResolvedValue([{ id: 'hh-1' }] as never);
      tx.household.count.mockResolvedValue(1);

      await read(service);

      expect(tx.apiKeyScope.findFirst).toHaveBeenCalledWith({
        where: {
          apiKeyId: 'key-1',
          resourceId: null,
          permission: { slug: 'read:household_member', retiredAt: null },
        },
        select: { id: true },
      });
      expect(tx.householdMember.findMany).toHaveBeenCalled();
    });

    it('reads no roster for an API key whose member read is not the roster scope', async () => {
      abilityService.getActingApiKeyId.mockReturnValue('key-1');
      tx.apiKeyScope.findFirst.mockResolvedValue(null);
      tx.household.findMany.mockResolvedValue([{ id: 'hh-1' }] as never);
      tx.household.count.mockResolvedValue(1);

      const page = await read(service);

      expect(tx.householdMember.findMany).not.toHaveBeenCalled();
      expect(page.rows).toEqual([{ id: 'hh-1', members: [], restorableUntil: UNTIL }]);
    });

    it('asks a session for no key scope', async () => {
      tx.household.findMany.mockResolvedValue([{ id: 'hh-1' }] as never);
      tx.household.count.mockResolvedValue(1);

      await read(service);

      expect(tx.apiKeyScope.findFirst).not.toHaveBeenCalled();
      expect(tx.householdMember.findMany).toHaveBeenCalled();
    });

    it('gives each row the end of the acting user’s restore window, null when it has none', async () => {
      tx.household.findMany.mockResolvedValue([{ id: 'hh-2' }, { id: 'hh-1' }] as never);
      tx.household.count.mockResolvedValue(2);

      await expect(read(service)).resolves.toEqual({
        rows: [
          { id: 'hh-2', members: [], restorableUntil: null },
          { id: 'hh-1', members: [], restorableUntil: UNTIL },
        ],
        total: 2,
      });
    });

    // `null` already means "no end date", so a row with no window must not
    // borrow it and advertise an undo that never closes.
    it('fails rather than answer null for a row the scope let through without a window', async () => {
      tx.household.findMany.mockResolvedValue([{ id: 'hh-elsewhere' }] as never);
      tx.household.count.mockResolvedValue(1);

      await expect(read(service)).rejects.toThrow('household hh-elsewhere was listed with no restore window');
    });

    // Most users hold no grant. The read is still composed, or the envelope
    // guard would answer them 500 instead of an empty page.
    it('still composes when the acting user holds no grant, matching nothing', async () => {
      tx.userPermission.findMany.mockResolvedValue([]);

      await expect(read(service)).resolves.toEqual({ rows: [], total: 0 });
      expect(compose).toHaveBeenCalledWith(ResourceType.Household, Action.read, {
        deletedAt: { not: null },
        id: { in: [] },
      });
    });

    // PROVISIONAL, as for the household list (#395).
    it('refuses an actor kind with no user behind it before reading anything', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      await expect(read(service)).rejects.toThrow(ForbiddenException);
      expect(db.$transaction).not.toHaveBeenCalled();
    });
  });
});

interface HouseholdWithMembers extends Household {
  members: { userId: string }[];
}
