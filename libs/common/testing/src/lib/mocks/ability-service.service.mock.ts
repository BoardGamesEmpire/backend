import type { Mocked } from 'jest-mock';
import * as jest from 'jest-mock';

/**
 * Redeclaring here to avoid a circular dependency on the real AbilityService in permissions lib
 */
declare class AbilityService {
  getCurrentResourceConditions(resourceType: string, action: string, field?: string): unknown[];
  getResourceConditionsForAbilities(abilities: unknown[], resourceType: string, action: string): unknown[];
  getCurrentAbilities(): unknown[];
  getCurrentAccess(resourceTypes: readonly string[]): Record<string, Record<string, string>>;
  getActingUserId(): string;
  getActingApiKeyId(): string | null;
  getTriggeringUserAbility(): unknown | null;
  primeCurrentActor(): Promise<void>;
  resolveAbilitiesForActor(actor: unknown): Promise<unknown[]>;
  assertCurrentActorCan(action: string, resourceType: string, instance: Record<string, unknown>): void;
  currentActorCan(action: string, resourceType: string, instance: Record<string, unknown>): boolean;
  userAbilityWithin(tx: unknown, userId: string): Promise<AbilityService['currentActorCan']>;
}

/** Stable sentinel returned by the mocked condition resolvers, so specs can
 *  assert it flows into a Prisma `where.AND` without hand-rolling a value. */
export const MOCK_RESOURCE_CONDITION = { __mockAbilityCondition: true } as const;

/** Stable sentinel ability returned by the mocked `resolveAbilitiesForActor`.
 *  Never `[]`: the real method throws rather than return an empty set. */
export const MOCK_ABILITY = { __mockAbility: true } as const;

/** Default acting user id returned by the mocked `getActingUserId`. */
export const MOCK_ACTING_USER_ID = 'mock-acting-user-id';

/** The subset of AbilityService consumed by feature services/guards. */
export type MockAbilityService = Mocked<
  Pick<
    AbilityService,
    | 'getCurrentResourceConditions'
    | 'getResourceConditionsForAbilities'
    | 'getCurrentAbilities'
    | 'getCurrentAccess'
    | 'getActingUserId'
    | 'getActingApiKeyId'
    | 'getTriggeringUserAbility'
    | 'primeCurrentActor'
    | 'resolveAbilitiesForActor'
    | 'assertCurrentActorCan'
    | 'currentActorCan'
    | 'userAbilityWithin'
  >
>;

/**
 * Creates a typed AbilityService mock with sensible, non-throwing defaults:
 * condition resolvers return `[MOCK_RESOURCE_CONDITION]` (a non-empty filter,
 * never the dangerous `AND: []`), `resolveAbilitiesForActor` resolves
 * `[MOCK_ABILITY]`, `getCurrentAccess` answers `{}`, `getActingUserId`
 * returns `MOCK_ACTING_USER_ID`, `getActingApiKeyId` returns `null` (a
 * session, not a key), and the instance check `assertCurrentActorCan` allows
 * (returns without throwing), as `currentActorCan` and `userAbilityWithin`'s check do (answer `true`). Override per spec via the returned
 * jest.fns or the `overrides` argument.
 *
 * @example
 *   abilityService = createMockAbilityService();
 *   // providers: { provide: AbilityService, useValue: abilityService }
 *   expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Game, Action.read);
 */
export function createMockAbilityService(overrides: Partial<MockAbilityService> = {}): MockAbilityService {
  return {
    getCurrentResourceConditions: jest
      .fn<AbilityService['getCurrentResourceConditions']>()
      .mockReturnValue([MOCK_RESOURCE_CONDITION]),
    getResourceConditionsForAbilities: jest
      .fn<AbilityService['getResourceConditionsForAbilities']>()
      .mockReturnValue([MOCK_RESOURCE_CONDITION]),
    getCurrentAbilities: jest.fn<AbilityService['getCurrentAbilities']>().mockReturnValue([]),
    getCurrentAccess: jest.fn<AbilityService['getCurrentAccess']>().mockReturnValue({}),
    getActingUserId: jest.fn<AbilityService['getActingUserId']>().mockReturnValue(MOCK_ACTING_USER_ID),
    getActingApiKeyId: jest.fn<AbilityService['getActingApiKeyId']>().mockReturnValue(null),
    getTriggeringUserAbility: jest.fn<AbilityService['getTriggeringUserAbility']>().mockReturnValue(null),
    primeCurrentActor: jest.fn<AbilityService['primeCurrentActor']>().mockResolvedValue(undefined),
    resolveAbilitiesForActor: jest.fn<AbilityService['resolveAbilitiesForActor']>().mockResolvedValue([MOCK_ABILITY]),
    assertCurrentActorCan: jest.fn<AbilityService['assertCurrentActorCan']>(),
    currentActorCan: jest.fn<AbilityService['currentActorCan']>().mockReturnValue(true),
    userAbilityWithin: jest.fn<AbilityService['userAbilityWithin']>().mockResolvedValue(() => true),
    ...overrides,
  };
}
