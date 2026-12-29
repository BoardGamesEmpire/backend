import type { Household, HouseholdMember, HouseholdSettings } from '@bge/database';
import type { HttpResponseLike, RequestDescription, Wire } from '../support/wire';
import { envelopeFailure, isRecord } from '../support/wire';

/**
 * Wire-contract types and fail-loud response parsers shared by the household
 * e2e suites (#257).
 *
 * Why parsers rather than casts: `supertest`'s `response.body` is `any`, so
 * every assertion against it is unchecked by construction — a renamed envelope
 * key surfaces as `expect(undefined).toBe('...')`, which names neither the key
 * nor the change. These functions validate the minimum that makes the typing
 * honest and throw something actionable otherwise, the same contract
 * `@bge/testing-e2e`'s `extractUserId` / `extractSessionToken` hold for the
 * signup response.
 *
 * The aggregate-independent half of that machinery — `Wire`, `HttpResponseLike`,
 * and the failure message — moved to `../support/wire.ts` when the feedback
 * suite became its second consumer (#262). Re-exported below so this module's
 * public surface is unchanged.
 *
 * The constraint name below is kept in this suite rather than in `@bge/household`
 * deliberately, matching the reasoning in `signup.ts`: this suite is black-box,
 * and importing the product lib would pull its Nest module graph (controller
 * decorators, `@bge/permissions`, `@bge/i18n`, rxjs) into the test process to
 * read one string. What is asserted here is what POSTGRES reports, which is a
 * database fact rather than an application constant.
 */

export type { HttpResponseLike, RequestDescription, Wire } from '../support/wire';

export type HouseholdWire = Wire<Household>;

/**
 * The roster row as the API RETURNS it, which is narrower than the model.
 *
 * `HouseholdMember` declares eight scalars; the routes publish six. Membership
 * provenance — `origin` and `addedById` (#276) — is an audit surface the reads
 * stopped returning (#296). Keeping it in this type would let
 * `expect(member.origin).toBe(...)` typecheck and then fail at runtime with
 * `expect(undefined)`, which is the vacuous assertion this module exists to
 * prevent.
 *
 * `Pick` rather than `Omit` deliberately: `Pick`'s key parameter is constrained
 * to `keyof HouseholdMember`, so renaming or dropping a published column is a
 * compile error HERE. `Omit` accepts keys the model no longer carries and
 * silently omits nothing, which would let the same drift back in from the other
 * direction.
 *
 * Restated rather than imported from `@bge/household` for the reason in the
 * file header, and for one more: deriving this from the service's own payload
 * type would widen automatically if a read regressed to `include:`, so the
 * suite would stop being an independent check of the wire contract.
 */
export type HouseholdMemberWire = Wire<
  Pick<HouseholdMember, 'id' | 'userId' | 'householdId' | 'collectionSharing' | 'createdAt' | 'updatedAt'>
>;

/** The `role` embed on a member in `getHouseholdById`'s select shape. */
export interface HouseholdRoleProjection {
  readonly role: { readonly id: string; readonly name: string };
}

/**
 * Deliberately partial: the detail read also embeds each member's `user`,
 * which nothing here asserts on yet. Omitting it fails in the safe direction —
 * an assertion on it is a compile error, not a green test against `undefined`
 * — so it is added when a spec first needs it rather than kept speculatively
 * in step with the service.
 */
export interface HouseholdMemberProjection extends HouseholdMemberWire {
  readonly role: HouseholdRoleProjection | null;
}

/**
 * How a person is rendered wherever a household read names one.
 *
 * Named rather than inlined because the service shares ONE select for this
 * (`ACTOR_SELECT`), so the roster's `user` and an invite's `inviter` cannot
 * drift into two spellings of the same thing. The wire side should not be the
 * place that reintroduces the drift.
 */
export interface ActorProjection {
  readonly id: string;
  readonly profile: { readonly avatarUrl: string | null; readonly displayName: string | null } | null;
  readonly username: string;
}

/** The `languageTag` select in `getHouseholdById` / `getHouseholdsForUser`. */
export interface LanguageTagProjection {
  readonly id: string;
  readonly tag: string;
}

/** A household's settings as the detail, the lists and `PATCH` publish them (#166, #367). */
export type HouseholdSettingsProjection = Wire<
  Pick<HouseholdSettings, 'memberInvitePolicy' | 'memberSharePolicy' | 'gamePoolReach'>
>;

/**
 * `getHouseholdById`'s shape: the row plus its member, language and settings
 * embeds. No invites (#665): they are listed at `/households/:householdId/invites`.
 */
export interface HouseholdDetail extends HouseholdWire {
  readonly languageTag: LanguageTagProjection | null;
  readonly members: readonly HouseholdMemberProjection[];
  readonly settings: HouseholdSettingsProjection | null;
}

export interface CreateHouseholdEnvelope {
  readonly household: HouseholdWire;
  readonly message: string;
}

export interface ReadHouseholdEnvelope {
  readonly household: HouseholdDetail;
}

export interface PaginationWire {
  readonly hasMore: boolean;
  readonly limit: number;
  readonly page: number;
  readonly total: number;
  readonly totalPages: number;
}

export interface ListHouseholdsEnvelope {
  readonly households: readonly HouseholdWire[];
  readonly pagination: PaginationWire;
}

const fail = envelopeFailure('apps/api-e2e/src/household/household-wire.ts');

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * Narrows an unknown value to a household row: an object carrying a non-empty
 * string `id`. Only `id` is checked, on purpose — it is the one field every
 * caller depends on, and validating the full column set here would make this
 * module a second copy of the Prisma schema that has to be maintained in step
 * with it.
 */
function asHousehold(value: unknown): HouseholdWire | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const id = value['id'];

  return isNonEmptyString(id) ? (value as unknown as HouseholdWire) : undefined;
}

/** `POST /api/households` / `PATCH` / `DELETE`: `{ message, household }`. */
export function createEnvelope(response: HttpResponseLike, request: RequestDescription): CreateHouseholdEnvelope {
  if (!isRecord(response.body)) {
    return fail('the body is not an object', request, response);
  }

  const household = asHousehold(response.body['household']);
  if (household === undefined) {
    return fail("it carried no 'household' object with a string id", request, response);
  }

  const message = response.body['message'];
  if (typeof message !== 'string') {
    return fail("it carried no 'message' string", request, response);
  }

  return { message, household };
}

export interface DeleteHouseholdEnvelope extends CreateHouseholdEnvelope {
  /** ISO timestamp the owners' recovery window ends at, or `null` when the delete issued none (#175). */
  readonly restorableUntil: string | null;
}

/**
 * `DELETE /api/households/:id`: `{ message, household, restorableUntil }`.
 *
 * `restorableUntil` must be PRESENT, as a parseable timestamp or `null`. A
 * missing key would read as `null` to a client, which then offers no undo for
 * a delete that has one.
 */
export function deleteEnvelope(response: HttpResponseLike, request: RequestDescription): DeleteHouseholdEnvelope {
  const { message, household } = createEnvelope(response, request);
  const body = response.body as Record<string, unknown>;

  const problem = restorableUntilProblem(body);
  if (problem !== undefined) {
    return fail(`it carried ${problem}`, request, response);
  }

  return { message, household, restorableUntil: body['restorableUntil'] as string | null };
}

/**
 * What is wrong with `record`'s `restorableUntil`, or `undefined` when it is a
 * parseable timestamp or `null`. Both routes that send it must send it, so a
 * missing key is wrong too: a client reads it as `null`.
 */
function restorableUntilProblem(record: Record<string, unknown>): string | undefined {
  if (!('restorableUntil' in record)) {
    return "no 'restorableUntil' key";
  }

  const value = record['restorableUntil'];

  return value === null || (typeof value === 'string' && !Number.isNaN(Date.parse(value)))
    ? undefined
    : "a 'restorableUntil' that is neither null nor a timestamp";
}

/** `GET /api/households/:id`: `{ household }` with member and language embeds. */
export function readEnvelope(response: HttpResponseLike, request: RequestDescription): ReadHouseholdEnvelope {
  if (!isRecord(response.body)) {
    return fail('the body is not an object', request, response);
  }

  const household = asHousehold(response.body['household']);
  if (household === undefined) {
    return fail("it carried no 'household' object with a string id", request, response);
  }

  if (!Array.isArray((household as unknown as HouseholdDetail).members)) {
    return fail("the household carried no 'members' array", request, response);
  }

  // Every reader of the household gets this read, a member's friends included,
  // and only the household's owners and admins, and staff, read its invites
  // (#665). Refused here so every detail read in the suite checks it, not only
  // the test that names it.
  if ('invites' in household) {
    return fail("the household carried an 'invites' key", request, response);
  }

  // The games a member excluded from the household filter their game sample
  // and go no further: what they held back is not every reader's to see
  // (#868). Checked per entry, so an entry that is not an object fails here
  // rather than passing the check unread.
  for (const member of (household as unknown as HouseholdDetail).members as unknown[]) {
    if (!isRecord(member)) {
      return fail('a roster entry is not an object', request, response);
    }

    if ('excludedFromHouseholds' in member) {
      return fail("a roster entry carried an 'excludedFromHouseholds' key", request, response);
    }
  }

  return { household: household as unknown as HouseholdDetail };
}

export interface MemberEnvelope {
  readonly member: HouseholdMemberProjection;
  readonly message: string;
}

/**
 * `DELETE …/members/:memberId` and `DELETE …/members/me`: `{ message, member }`,
 * where `member` is the membership that was deleted. `PATCH …/members/me`
 * answers the same envelope with the caller's changed roster row (#367).
 *
 * `userId` is checked as well as `id`, unlike the household rows above: the
 * remove and leave cases assert WHOSE membership went, and `userId` is the
 * field that says.
 */
export function memberEnvelope(response: HttpResponseLike, request: RequestDescription): MemberEnvelope {
  if (!isRecord(response.body)) {
    return fail('the body is not an object', request, response);
  }

  const member = response.body['member'];
  if (!isRecord(member) || !isNonEmptyString(member['id']) || !isNonEmptyString(member['userId'])) {
    return fail("it carried no 'member' object with a string id and userId", request, response);
  }

  const message = response.body['message'];
  if (typeof message !== 'string') {
    return fail("it carried no 'message' string", request, response);
  }

  return { message, member: member as unknown as HouseholdMemberProjection };
}

/**
 * The ids in one member's game sample on `GET /api/households/:id`, from
 * `members[].user.gameCollections` (#514).
 *
 * A parser of its own rather than a field on {@link HouseholdMemberProjection}:
 * only the detail read embeds the sample, and only one suite reads it. A
 * missing member or sample fails here, because an absent array would make
 * every "this entry is not shown" assertion pass without reading a response.
 */
export function memberGameSampleIds(
  response: HttpResponseLike,
  request: RequestDescription,
  memberUserId: string,
): string[] {
  const { household } = readEnvelope(response, request);

  const member: unknown = household.members.find((entry) => entry.userId === memberUserId);
  if (!isRecord(member)) {
    return fail(`it carried no member with userId '${memberUserId}'`, request, response);
  }

  const user = member['user'];
  const sample = isRecord(user) ? user['gameCollections'] : undefined;
  if (!Array.isArray(sample)) {
    return fail(`member '${memberUserId}' carried no 'user.gameCollections' array`, request, response);
  }

  const ids: string[] = [];
  for (const entry of sample) {
    const id = isRecord(entry) ? entry['id'] : undefined;
    if (!isNonEmptyString(id)) {
      return fail(`one of member '${memberUserId}'s sampled games has no string id`, request, response);
    }

    ids.push(id);
  }

  return ids;
}

const isNonNegativeInteger = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * Narrows the shared pagination envelope (#230). Every field is checked, unlike
 * the household rows above: this envelope is the contract the endpoint gained,
 * so a missing or mistyped member of it is exactly the regression worth failing
 * on — and a client that reads `hasMore` off `undefined` pages forever.
 *
 * The types alone are not the contract, so the ranges and the two derived
 * relations are checked as well: `page` is 1-based, `totalPages` is the ceiling
 * of `total / limit` (zero rows meaning zero pages), and `hasMore` says whether
 * a page follows this one. A response satisfying the types but not the
 * arithmetic — `page: -1`, `limit: 0`, a `totalPages` that contradicts `total`
 * — is a server bug the suite should fail on, not narrow past.
 */
export function asPagination(value: unknown): PaginationWire | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const { page, limit, total, totalPages, hasMore } = value;

  if (![page, limit, total, totalPages].every(isNonNegativeInteger) || typeof hasMore !== 'boolean') {
    return undefined;
  }

  // Narrowed by the guard above; destructured members do not carry it through.
  const [pageNumber, pageSize, rowCount, pageCount] = [page, limit, total, totalPages] as number[];

  if (pageNumber < 1 || pageSize < 1) {
    return undefined;
  }

  if (pageCount !== Math.ceil(rowCount / pageSize) || hasMore !== pageNumber < pageCount) {
    return undefined;
  }

  return value as unknown as PaginationWire;
}

/** `GET /api/households`: `{ households: [...], pagination }`. */
export function listEnvelope(response: HttpResponseLike, request: RequestDescription): ListHouseholdsEnvelope {
  if (!isRecord(response.body)) {
    return fail('the body is not an object', request, response);
  }

  const households = response.body['households'];
  if (!Array.isArray(households)) {
    return fail("it carried no 'households' array", request, response);
  }

  const rows: HouseholdWire[] = [];
  for (const entry of households) {
    const row = asHousehold(entry);
    if (row === undefined) {
      return fail('one of its households is not an object with a string id', request, response);
    }

    rows.push(row);
  }

  const pagination = asPagination(response.body['pagination']);
  if (pagination === undefined) {
    return fail(
      "it carried no 'pagination' envelope whose page, limit, total, totalPages and hasMore agree",
      request,
      response,
    );
  }

  // Both bounds on the row count, and only the upper ones. `limit` is the page's
  // declared capacity, so a longer page means a `take` stopped being applied —
  // the unbounded read the pagination caps exist to prevent (#11). `total` counts
  // the same actor-scoped set the rows came from, so a page longer than the total
  // means the two disagree about scope, which is what the shared snapshot exists
  // to rule out (#230).
  //
  // A SHORT page stays legitimate under both — it is the last page, or a read
  // that filters rows after the query — so the tempting stronger rules ("full
  // whenever hasMore is set", "equal to total on a single page") would fail the
  // suite for correct responses.
  if (rows.length > pagination.limit) {
    return fail(
      `it carried ${rows.length} households, more than its pagination limit of ${pagination.limit}`,
      request,
      response,
    );
  }

  if (rows.length > pagination.total) {
    return fail(
      `it carried ${rows.length} households, more than the total of ${pagination.total} it declares`,
      request,
      response,
    );
  }

  // The third of the three server-side arguments, one check each: `take` (limit),
  // the scoped count (total), and now `skip`. Past the final page the derived
  // skip exceeds every matching row, so rows there mean the skip was dropped or
  // mis-derived — a regression the other two bounds sail past, since those rows
  // fit both the page size and the total. An EMPTY out-of-range page is the
  // honest answer and stays valid.
  if (rows.length > 0 && pagination.page > pagination.totalPages) {
    return fail(
      `it carried ${rows.length} households for page ${pagination.page}, after its final page ${pagination.totalPages}`,
      request,
      response,
    );
  }

  return { households: rows, pagination };
}

/** A row of `GET /api/households/restorable` (#542): the list row with its roster, and when the window ends. */
export interface RestorableHouseholdWire extends HouseholdWire {
  readonly members: readonly HouseholdMemberProjection[];

  /** ISO timestamp the acting user's restore window ends at, or `null` when their grant has no end date. */
  readonly restorableUntil: string | null;
}

export interface ListRestorableHouseholdsEnvelope {
  readonly households: readonly RestorableHouseholdWire[];
  readonly pagination: PaginationWire;
}

/**
 * `GET /api/households/restorable`: the list envelope, where every row also
 * carries its roster and `restorableUntil`.
 *
 * `restorableUntil` must be PRESENT on each row, as a parseable timestamp or
 * `null`, as on {@link deleteEnvelope}: a missing key reads as `null`, which
 * here means a window with no end. The roster is checked
 * because it is how a household owner recognises a household they deleted.
 */
export function restorableListEnvelope(
  response: HttpResponseLike,
  request: RequestDescription,
): ListRestorableHouseholdsEnvelope {
  const { households, pagination } = listEnvelope(response, request);

  for (const household of households) {
    const row = household as unknown as Record<string, unknown>;

    if (!Array.isArray(row['members'])) {
      return fail(`household '${household.id}' carried no 'members' array`, request, response);
    }

    const problem = restorableUntilProblem(row);
    if (problem !== undefined) {
      return fail(`household '${household.id}' carried ${problem}`, request, response);
    }
  }

  return { households: households as readonly RestorableHouseholdWire[], pagination };
}

/** The game summary every game pool read returns a game as (#367). */
export interface GameSummaryWire {
  readonly description: string | null;
  readonly id: string;
  readonly thumbnail: string | null;
  readonly title: string;
}

/**
 * One of the caller's excluded games, as `…/members/me/excluded-games`
 * returns it (#170). The reason is the caller's own note, returned to them
 * here and nowhere else. An entry for a product carries the product instead of
 * a platform game (#1573).
 */
export interface ExcludedGameWire {
  readonly collectionEntryId: string;
  readonly entity: 'game' | 'product';
  readonly excludedAt: string;
  readonly platformGame: { readonly game: GameSummaryWire; readonly id: string } | null;
  readonly product: { readonly id: string; readonly title: string } | null;
  readonly productId: string | null;
  readonly reason: string | null;
}

export interface ExcludedGameEnvelope {
  readonly excludedGame: ExcludedGameWire;
  readonly message: string;
}

export interface ExcludedGamesEnvelope {
  readonly excludedGames: readonly ExcludedGameWire[];
}

/**
 * Narrows an excluded game: a string entry id, a `reason` that is a string or
 * `null` (never missing, since a missing key reads as no reason to a client
 * that set one), and the game or product it holds, as `entity` says.
 */
function asExcludedGame(value: unknown): ExcludedGameWire | undefined {
  if (!isRecord(value) || !isNonEmptyString(value['collectionEntryId'])) {
    return undefined;
  }

  const reason = value['reason'];
  if (reason !== null && typeof reason !== 'string') {
    return undefined;
  }

  const { entity, platformGame, product } = value;
  const game = isRecord(platformGame) ? platformGame['game'] : undefined;
  const holdsGame = entity === 'game' && product === null && isRecord(game) && isNonEmptyString(game['id']);
  const holdsProduct =
    entity === 'product' && platformGame === null && isRecord(product) && isNonEmptyString(product['id']);

  return holdsGame || holdsProduct ? (value as unknown as ExcludedGameWire) : undefined;
}

/** `POST …/members/me/excluded-games`: `{ message, excludedGame }` (#170). */
export function excludedGameEnvelope(response: HttpResponseLike, request: RequestDescription): ExcludedGameEnvelope {
  if (!isRecord(response.body)) {
    return fail('the body is not an object', request, response);
  }

  const excludedGame = asExcludedGame(response.body['excludedGame']);
  if (excludedGame === undefined) {
    return fail(
      "it carried no 'excludedGame' with a string collectionEntryId, a reason and the game or product its entity names",
      request,
      response,
    );
  }

  const message = response.body['message'];
  if (typeof message !== 'string') {
    return fail("it carried no 'message' string", request, response);
  }

  return { message, excludedGame };
}

/** `GET …/members/me/excluded-games`: `{ excludedGames }` (#170). */
export function excludedGamesEnvelope(response: HttpResponseLike, request: RequestDescription): ExcludedGamesEnvelope {
  if (!isRecord(response.body) || !Array.isArray(response.body['excludedGames'])) {
    return fail("it carried no 'excludedGames' array", request, response);
  }

  const excludedGames: ExcludedGameWire[] = [];
  for (const entry of response.body['excludedGames'] as unknown[]) {
    const excludedGame = asExcludedGame(entry);
    if (excludedGame === undefined) {
      return fail(
        'one of its excluded games has no string collectionEntryId, reason or platformGame.game',
        request,
        response,
      );
    }

    excludedGames.push(excludedGame);
  }

  return { excludedGames };
}

/** One collection entry that puts a game in a household's game pool, and whose it is (#367). */
export interface GamePoolOwnerWire {
  readonly collectionEntryId: string;
  readonly memberId: string;
  readonly platform: { readonly id: string; readonly name: string };
  readonly user: ActorProjection;
}

/** A row of `GET /api/households/:id/games` (#367): a game, and the owners the caller can see. */
export interface GamePoolRowWire extends GameSummaryWire {
  readonly owners: readonly GamePoolOwnerWire[];
}

export interface GamePoolEnvelope {
  readonly games: readonly GamePoolRowWire[];
  readonly pagination: PaginationWire;
}

/**
 * `GET /api/households/:id/games`: `{ games, pagination }` (#367). Every row
 * must carry a non-empty `owners` array of entries with string ids: a game is
 * in the game pool only through an entry, so a row with no owner is one the
 * read should not have counted.
 *
 * The page bounds are the ones {@link listEnvelope} checks, for its reasons.
 */
export function gamePoolEnvelope(response: HttpResponseLike, request: RequestDescription): GamePoolEnvelope {
  if (!isRecord(response.body) || !Array.isArray(response.body['games'])) {
    return fail("it carried no 'games' array", request, response);
  }

  const games = response.body['games'] as unknown[];

  for (const row of games) {
    if (!isRecord(row) || !isNonEmptyString(row['id']) || !Array.isArray(row['owners'])) {
      return fail("one of its games has no string id or no 'owners' array", request, response);
    }

    const owners = row['owners'] as unknown[];
    const valid =
      owners.length > 0 &&
      owners.every(
        (owner) =>
          isRecord(owner) &&
          isNonEmptyString(owner['collectionEntryId']) &&
          isNonEmptyString(owner['memberId']) &&
          isRecord(owner['user']) &&
          isRecord(owner['platform']),
      );

    if (!valid) {
      return fail(
        `game '${row['id']}' carried no owners, or an owner without collectionEntryId, memberId, user and platform`,
        request,
        response,
      );
    }
  }

  const pagination = asPagination(response.body['pagination']);
  if (pagination === undefined) {
    return fail(
      "it carried no 'pagination' envelope whose page, limit, total, totalPages and hasMore agree",
      request,
      response,
    );
  }

  if (games.length > pagination.limit || games.length > pagination.total) {
    return fail(
      `it carried ${games.length} games, more than its limit ${pagination.limit} or total ${pagination.total}`,
      request,
      response,
    );
  }

  return { games: games as unknown as readonly GamePoolRowWire[], pagination };
}

/** A household owner as a row of `GET /api/admin/households` names them (#419). */
export interface AdminHouseholdOwnerWire {
  readonly displayName: string | null;
  readonly userId: string;
  readonly username: string;
}

/**
 * A row of `GET /api/admin/households` (#419): six household columns, the
 * member count and the household owners. `Pick`, for the reason
 * {@link HouseholdMemberWire} gives.
 */
export type AdminHouseholdWire = Wire<
  Pick<Household, 'id' | 'name' | 'image' | 'reach' | 'createdAt' | 'deletedAt'>
> & {
  readonly memberCount: number;
  readonly owners: readonly AdminHouseholdOwnerWire[];
};

export interface ListAdminHouseholdsEnvelope {
  readonly households: readonly AdminHouseholdWire[];
  readonly pagination: PaginationWire;
}

/** Every key a row of the staff households list publishes, and no other. */
export const ADMIN_HOUSEHOLD_ROW_KEYS = [
  'createdAt',
  'deletedAt',
  'id',
  'image',
  'memberCount',
  'name',
  'owners',
  'reach',
] as const;

const ADMIN_HOUSEHOLD_OWNER_KEYS = ['displayName', 'userId', 'username'] as const;

const hasExactKeys = (record: Record<string, unknown>, keys: readonly string[]): boolean =>
  JSON.stringify(Object.keys(record).sort()) === JSON.stringify([...keys].sort());

/**
 * `GET /api/admin/households`: the list envelope, with each row checked in
 * full, unlike the member-facing lists. The row is a `select` that names
 * every column it publishes (#419), so a key beyond the eight, a roster, or
 * an owner shaped otherwise is the regression the suite should fail on.
 */
export function adminListEnvelope(
  response: HttpResponseLike,
  request: RequestDescription,
): ListAdminHouseholdsEnvelope {
  const { households, pagination } = listEnvelope(response, request);

  for (const household of households) {
    const row = household as unknown as Record<string, unknown>;

    if (!hasExactKeys(row, ADMIN_HOUSEHOLD_ROW_KEYS)) {
      return fail(
        `household '${household.id}' carried the keys [${Object.keys(row).sort().join(', ')}], not exactly ` +
          `[${ADMIN_HOUSEHOLD_ROW_KEYS.join(', ')}]`,
        request,
        response,
      );
    }

    if (!isNonNegativeInteger(row['memberCount'])) {
      return fail(
        `household '${household.id}' carried a 'memberCount' that is not a non-negative integer`,
        request,
        response,
      );
    }

    const owners = row['owners'];
    if (!Array.isArray(owners)) {
      return fail(`household '${household.id}' carried no 'owners' array`, request, response);
    }

    for (const owner of owners as unknown[]) {
      const valid =
        isRecord(owner) &&
        hasExactKeys(owner, ADMIN_HOUSEHOLD_OWNER_KEYS) &&
        isNonEmptyString(owner['userId']) &&
        isNonEmptyString(owner['username']) &&
        (owner['displayName'] === null || typeof owner['displayName'] === 'string');

      if (!valid) {
        return fail(
          `one of household '${household.id}'s owners is not { userId, username, displayName: string | null }`,
          request,
          response,
        );
      }
    }
  }

  return { households: households as unknown as readonly AdminHouseholdWire[], pagination };
}

/**
 * DB name of the `@@unique([createdById, clientRequestId])` constraint, as
 * mapped in `prisma/models/household/household.prisma`. The application never
 * names it: replay keys off the row under the key (#252), so this suite holds
 * the only copy. See the file header for why a suite keeps its own.
 */
export const HOUSEHOLD_CLIENT_REQUEST_ID_CONSTRAINT = 'household_created_by_client_request_id_unique';

/**
 * MEASURED, 2026-08-10: a P2002 from this constraint arrives with NO usable
 * `meta.target` under `@prisma/client@7.8.0` + `PrismaPg` on Postgres 17.
 *
 * This began as a pinned expectation that the mapped constraint name would be
 * reported (#257). The first run against a real database said otherwise,
 * and the consequence was not a wrong constant: `HouseholdService` discriminated
 * replays on `meta.target`, so it matched nothing, every keyed retry rethrew, and
 * #210's guarantee had inverted into a 500 on exactly the request it exists to
 * make safe. Same defect in `FeedbackService` (#251).
 *
 * Both now key replay off the presence of a row under the composite key, which is
 * shape-independent, so neither reads `meta.target` any more.
 *
 * NO READER REMAINS. `HouseholdMemberService.isDuplicateMembership` was the last
 * one; #298 moved it onto the constraint identity under
 * `meta.driverAdapterError.cause.constraint`, which is populated. It could not
 * adopt the row-lookup fix — it runs inside a transaction Postgres has already
 * aborted, so it cannot re-read — and it answers a documented 409 when the payload
 * carries no identity, so nothing in the application depends on `meta.target`.
 *
 * What remains worth asserting is the assumption itself — see the probe in
 * `household-idempotency.spec.ts` for this constraint, and
 * `apps/api-e2e/src/database/p2002-shape.spec.ts` for the shape the member
 * discriminator reads. If a future Prisma populates `target`, those tests go red
 * and this note is where to start reading; a populated target would be welcome but
 * must not quietly become load-bearing again.
 */
export const P2002_REPORTS_NO_USABLE_TARGET = true;

/**
 * Normalizes a `meta.target` to the list of names a `meta`-sniffing
 * discriminator would have tested. Retained after that approach was removed from
 * `HouseholdService` and `FeedbackService`, because asserting this comes back
 * EMPTY is how the probe pins the finding above without depending on whether
 * `meta` is absent entirely or merely lacks a `target`.
 *
 * NOT the production normalizer. `constraintIdentity` in `@bge/database` is that,
 * and it reads a union of sources rather than `target` alone. This stays local to
 * the suite because its whole job is to assert an ABSENCE, which the production
 * helper deliberately reports as `unknown` rather than as an empty list.
 */
export function constraintTargetNames(target: unknown): string[] {
  if (typeof target === 'string') {
    return [target];
  }

  if (Array.isArray(target)) {
    return target.filter((entry): entry is string => typeof entry === 'string');
  }

  return [];
}
