import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import {
  ApiPaginatedEnvelope,
  assertListScopeComposed,
  DefaultPaginationQueryDto,
  paginated,
  RandomSampleQueryDto,
} from '@bge/shared';
import { Body, Controller, Delete, Get, HttpCode, Logger, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { HOUSEHOLD_RESTORE_WINDOW_DAYS, HOUSEHOLD_ROSTER_DESCRIPTION } from './constants/household.constants';
import { CreateHouseholdDto, UpdateHouseholdDto } from './dto';
import { HouseholdGamePoolService } from './game-pool/household-game-pool.service';
import { AllowsDeletedHousehold, HouseholdLivenessGuard, HouseholdPathParam } from './guards/household-liveness.guard';
import { HouseholdService } from './household.service';

// Must stay out of the response cache: the offline-first client writes then
// re-reads to reconcile local state, and the list's contract lets it treat a
// household missing from a complete read as one it was removed from. A cache
// hit also skips the service, which is where a removed member is refused — the
// route guards here are type-level (#528).
@ApiBearerAuth()
@ApiSecurity('api_key')
// Liveness first: a missing or deleted household is 404 whatever the actor
// holds elsewhere, which the type-level policy check cannot tell (#299).
@HouseholdPathParam('id')
@UseGuards(HouseholdLivenessGuard, PoliciesGuard)
@ApiTags('households')
@Controller('households')
export class HouseholdController {
  private readonly logger = new Logger(HouseholdController.name);

  constructor(
    private readonly householdService: HouseholdService,
    private readonly gamePool: HouseholdGamePoolService,
  ) {}

  @ApiOperation({
    summary: 'List households the caller is a member of',
    description:
      'Membership-scoped: households the caller holds a `HouseholdMember` row for, and nothing else — the ' +
      'same kind of result for every caller. **Breaking change (#417).** This route previously widened with ' +
      'the caller: a plain user also received friends\u2019 `Friends`-visible households, and ' +
      'Owner/Admin/Moderator received every household on the server, so it answered a different question ' +
      'depending on who asked — and `pagination.total` was scoped the same way, so a client could not tell ' +
      'the cases apart (#365). A friend\u2019s `Friends`-visible household is still readable at ' +
      '`GET /households/:id`; listing another user\u2019s households is #485, and staff list every household ' +
      'at `GET /admin/households` (#419). Because it answers the same question for every caller, a **user session** ' +
      'may treat a household it has cached but does not find in the COMPLETE list as one it was removed from or one ' +
      'that was deleted. Deleted is not necessarily final: server staff can restore a deleted household at any time, ' +
      `and when one of its owners deleted it, its owners can for ${HOUSEHOLD_RESTORE_WINDOW_DAYS} days ` +
      '(`POST /households/:id/restore`, #175), so a household can reappear in a later read. Absence from one page ' +
      'says nothing about the others, and only a first page with `hasMore: false` is a complete, consistent read: a ' +
      'walk across pages is not one snapshot, so a household removed between two page requests shifts the rest up ' +
      'and can carry a live one past the boundary unseen. Treat what a walk missed as something to re-check, not as ' +
      'proof. An **API key** is additionally floored by its own permissions (effective access is key ∩ owner), so ' +
      'absence under a key also admits \u201coutside this key\u2019s scope\u201d — do not purge a cache from a ' +
      'key-authenticated read. Each of a key\u2019s scopes keeps its permission\u2019s conditions, applied where the ' +
      'key\u2019s owner holds that permission (#266). Paginated: `?page=` (1-based) and `?limit=`, with ' +
      'a `pagination` envelope carrying `total`, `totalPages` and `hasMore`; `total` counts the caller\u2019s ' +
      'visible memberships. `clientRequestId` is the client request id the founder sent with the create, or `null`. ' +
      'Every reader of this route gets it, so a client can match a create whose answer was lost (#942). See #230. ' +
      HOUSEHOLD_ROSTER_DESCRIPTION,
  })
  @ApiPaginatedEnvelope('households')
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'Insufficient permissions, or an actor kind with no memberships of its own (plugin, system, external) ' +
      '— new with #417, and provisional: see #395',
  })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Household))
  @Get()
  getHouseholdsForUser(@Query() pagination: DefaultPaginationQueryDto) {
    return from(this.householdService.getHouseholdsForUser(pagination)).pipe(
      map((page) => paginated('households', page, pagination, ResourceType.Household)),
    );
  }

  @ApiOperation({
    summary: 'List the deleted households the acting user can restore',
    description:
      'The deleted households the acting user holds an open restore window for. A household owner’s delete ' +
      `opens one for every household owner, for ${HOUSEHOLD_RESTORE_WINDOW_DAYS} days (\`DELETE /households/:id\`, ` +
      '#175). Each row is the `GET /households` row, with the roster as it stood at the delete, plus ' +
      '`restorableUntil`: when the acting user’s window ends (ISO timestamp), or `null` when their grant has ' +
      'no end date. That `null` is not DELETE’s, which means the delete opened no window. Restore a row ' +
      'through `POST /households/:id/restore`. A household leaves this list when its window ends, when anyone ' +
      'restores it, and when the acting user is denied the restore. A delete by server staff who are not among ' +
      'its household owners is moderation and opens no window, so that household is never listed; staff ' +
      'among its household owners delete as household owners, and it is. Staff list deleted households at ' +
      '`GET /admin/households?status=deleted` (#419). Read on demand, for instance by the screen that offers the ' +
      'undo: it is not part of the client’s hydrate. Nor is it a membership list, so a client never purges a ' +
      'household because it is missing here. An **API key** is floored by its key scopes (effective access is what ' +
      'both the key and its key owner may do): a key lists a household only when its key scopes allow reading ' +
      'households and restoring that household (#266). Its rows carry the roster only when its key scopes ' +
      'include `read:household_member`, unpinned; otherwise `members` is `[]` (#1837). Paginated: `?page=` (1-based) and `?limit=`, with the `pagination` envelope `GET /households` ' +
      'carries. See #542.',
  })
  @ApiPaginatedEnvelope('households')
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'Insufficient permissions, or an actor kind with no acting user (plugin, system, external), ' +
      'provisionally: see #395',
  })
  // `read`, for the restore route's reason: a household owner whose window
  // has lapsed, and who holds no other household, has no `update` rule on
  // Household. They get an empty page, not a 403. The service clips the rows
  // by the `update` rules.
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Household))
  // Above `GET :id`: routes match in the order they are declared, so below
  // it `restorable` would reach `getById` as an id.
  @Get('restorable')
  getRestorableHouseholdsForUser(@Query() pagination: DefaultPaginationQueryDto) {
    return from(this.householdService.getRestorableHouseholdsForUser(pagination)).pipe(
      map((page) => paginated('households', page, pagination, ResourceType.Household)),
    );
  }

  @ApiOperation({
    summary: 'Random games from the game pool of every household the caller belongs to',
    description:
      'Up to `size` games picked uniformly at random from the game pool across every live household the ' +
      'caller belongs to, plus `gameCount`, the number of distinct games in it. The game pool is the games ' +
      'members share with their household: an entry is in it when its owner has collection sharing on in that ' +
      'household and hasn\u2019t excluded it there. The caller\u2019s own shared entries count. A game several ' +
      'members own appears once and counts once. A game the caller can\u2019t open at `GET /games/:id` is left ' +
      'out. With no household, `games` is empty and `gameCount` is 0. Ask again for a different sample; ' +
      'responses are never cached. `size` is 1–50 and defaults to 10. See #960.',
  })
  @ApiResponse({
    status: Http.Ok,
    // The household lib models no row DTOs (#376).
    schema: {
      type: 'object',
      required: ['games', 'gameCount'],
      properties: {
        games: { type: 'array', items: { type: 'object', additionalProperties: true } },
        gameCount: { type: 'integer', minimum: 0 },
      },
    },
  })
  @ApiResponse({ status: Http.BadRequest, description: '`size` is not a whole number from 1 to 50' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'Insufficient permissions, or an actor kind with no memberships of its own (plugin, system, external) ' +
      '— provisional: see #395',
  })
  // The two types it serves: the game pool's entries, and their games.
  @CheckPolicies(
    (ability) => ability.can(Action.read, ResourceType.GameCollection) && ability.can(Action.read, ResourceType.Game),
  )
  @Get('game-pool/random')
  sampleGamePool(@Query() query: RandomSampleQueryDto) {
    return from(this.gamePool.sampleGamePool(query)).pipe(
      map((sample) => {
        assertListScopeComposed('games', ResourceType.Game);

        return sample;
      }),
    );
  }

  @ApiOperation({
    summary: 'List the game pool of one household',
    description:
      'The games the household’s members share with it, a page at a time. The game pool is the games ' +
      'members share with their household: an entry is in it when its owner has collection sharing on in this ' +
      'household and hasn’t excluded it here. Each row is a game, with `owners`: one per collection entry that ' +
      'puts it there, naming the member (`memberId`), the user, the entry (`collectionEntryId`) and its ' +
      '`platform`. A member who owns the game on two platforms is named twice. Owners are ordered by shown name, ' +
      'then `memberId`, then entry id, so one member’s entries stay together. Only entries the caller can read ' +
      'name an owner, and a game the caller can’t open at `GET /games/:id` is left out and not counted. Open to ' +
      'the household’s members, and, when its `gamePoolReach` is `Friends`, to a friend of a member who can ' +
      'read the household. Anyone let in this way sees only the entries they could already read. Anyone else, ' +
      'server staff included, is refused. Ordered by title, then id. Paginated: `?page=` (1-based) and ' +
      '`?limit=`, with a `pagination` envelope carrying `total`, `totalPages` and `hasMore`; `total` counts ' +
      'games, not entries. Pages are offsets into a live list, so a game added or removed between requests can ' +
      'shift the rows after it. See #367.',
  })
  @ApiPaginatedEnvelope('games')
  @ApiResponse({ status: Http.BadRequest, description: 'A page or limit out of range, or an unknown query parameter' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'Insufficient permissions, a household whose game pool is closed to the caller, or an actor kind with ' +
      'no user (plugin, system, external) — provisional: see #395',
  })
  @ApiResponse({ status: Http.NotFound, description: 'Household not found, or deleted' })
  // The household it opens, the entries that name the owners, and the games
  // that are the rows.
  @CheckPolicies(
    (ability) =>
      ability.can(Action.read, ResourceType.Household) &&
      ability.can(Action.read, ResourceType.GameCollection) &&
      ability.can(Action.read, ResourceType.Game),
  )
  // Beside the other game pool route, above `GET :id` with the household's
  // other reads (#367).
  @Get(':id/games')
  listGamePool(@Param('id') id: string, @Query() pagination: DefaultPaginationQueryDto) {
    return from(this.gamePool.listGamePool(id, pagination)).pipe(
      map((page) => paginated('games', page, pagination, ResourceType.Game)),
    );
  }

  @ApiOperation({
    summary: 'Create a household',
    description:
      'Idempotent when `clientRequestId` is supplied: a repeat submission with the same key (per user) ' +
      'returns the original household — same id, same 201 envelope — instead of creating a duplicate. ' +
      'The repeat payload is ignored (first writer wins). See #210. ' +
      'The household counts in the caller\u2019s quota on households they created, until it is deleted (#1931).',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.PaymentRequired,
    description: 'The caller has created as many households as their quota allows (code QUOTA_EXCEEDED)',
  })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.Household))
  @Post()
  create(@Body() createHouseholdDto: CreateHouseholdDto) {
    return from(this.householdService.create(createHouseholdDto)).pipe(
      // The service resolves the acting user, creates the household, and evicts
      // that user's permission graph (they just became a HouseholdOwner).
      map((household) => ({ message: t('success.household.created'), household })),
    );
  }

  @ApiOperation({
    summary: 'Read one household',
    description:
      'Returns the household with its settings and its roster. The roster is `select`-shaped (#296): it ' +
      'carries no membership provenance (`origin`, `addedById`). Each member also carries a random sample of ' +
      'up to five of their game collections. The household\u2019s invites are not included (#665): this route ' +
      'answers every member, plus a friend of any member when the household\u2019s reach admits friends ' +
      '(`read:households:friends`). The household\u2019s owners and admins list its invites at ' +
      '`GET /households/:householdId/invites`, and an inviter finds their own at `GET /invites/sent`. ' +
      '`clientRequestId` is the client request id the founder sent with the create, or `null`. Every reader of this ' +
      'route gets it, so a client can match a create whose answer was lost (#942). ' +
      HOUSEHOLD_ROSTER_DESCRIPTION,
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: 'Household not found, or deleted' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Household))
  @Get(':id')
  getById(@Param('id') id: string) {
    this.logger.debug(`Fetching household with ID: ${id}`);

    return from(this.householdService.getHouseholdById(id)).pipe(map((household) => ({ household })));
  }

  @ApiResponse({
    status: Http.BadRequest,
    description:
      'Invalid body, or a game pool reach wider than the household’s own reach ' +
      '(code GAME_POOL_REACH_WIDER_THAN_HOUSEHOLD, #367)',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: 'Household not found, or deleted' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.Household))
  @Patch(':id')
  update(@Param('id') id: string, @Body() updateHouseholdDto: UpdateHouseholdDto) {
    return from(this.householdService.updateHousehold(id, updateHouseholdDto)).pipe(
      map((household) => ({ message: t('success.household.updated', { id }), household })),
    );
  }

  @ApiOperation({
    summary: 'Delete a household (soft)',
    description:
      'Stamps `deletedAt` and hides the household from every read but `GET /households/restorable`, which ' +
      'lists it to the household owners who can still restore it; the roster and game shares are kept, and ' +
      'pending invites to the household and to its events are revoked. When one of the household’s owners deletes it, every owner can restore it ' +
      `until \`restorableUntil\` (ISO timestamp, ${HOUSEHOLD_RESTORE_WINDOW_DAYS} days on) through ` +
      '`POST /households/:id/restore`, and server staff can at any time. `restorableUntil` is `null` when the ' +
      'delete opened no undo for the caller: a delete by server staff is moderation, and only staff can undo it, ' +
      'and an operator may have denied the caller the restore. See #175.',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: 'Household not found, or already deleted' })
  @CheckPolicies((ability) => ability.can(Action.delete, ResourceType.Household))
  @Delete(':id')
  delete(@Param('id') id: string) {
    return from(this.householdService.deleteHousehold(id)).pipe(
      map(({ household, restorableUntil }) => ({
        message: t('success.household.deleted', { id }),
        household,
        restorableUntil,
      })),
    );
  }

  @ApiOperation({
    summary: 'Restore a soft-deleted household',
    description:
      'The undo of `DELETE /households/:id`: clears `deletedAt`, so the household and its roster are back as they ' +
      'were deleted. Invites the delete revoked stay revoked. Allowed for its owners until the `restorableUntil` ' +
      'the delete returned, and for server staff at any time. Answers 404 when there is nothing this caller may ' +
      'restore (an unknown id, a lapsed window, a caller who is not an owner), and 409 when the household is not ' +
      'deleted and the caller can read it, for instance a retry of a restore that already succeeded. See #175. ' +
      'A restored household counts again in its founder\u2019s quota on households: its founder can\u2019t restore it ' +
      'past that limit, and anyone else can (#1931).',
  })
  @ApiResponse({ status: Http.Ok, description: 'Household restored' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.PaymentRequired,
    description:
      'The caller created the household, and is at or over their quota; it stays deleted, and can still be ' +
      'restored (code QUOTA_EXCEEDED)',
  })
  @ApiResponse({ status: Http.NotFound, description: 'Nothing this caller may restore' })
  @ApiResponse({ status: Http.Conflict, description: 'The household is not deleted' })
  // `read`, not `update`, and not because restore is a read. The guard can
  // only ask whether the actor holds ANY rule for the pair. An ex-owner whose
  // window has lapsed and who holds no other household has no `update` rule on
  // Household at all, so an `update` check would answer them 403 while the
  // same user with a second household reached the service and got 404: the
  // split #299 removed, on the one route the liveness guard skips. Every user
  // holds `read:households`, so the service decides, scoping its write by the
  // actor's `update` rules. The guard still denies an actor with no abilities
  // and still applies an API key's scopes.
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Household))
  // Its target is a deleted household, which the liveness guard would 404.
  @AllowsDeletedHousehold()
  // Nothing is created, so 200, as for transfer-ownership. Nest's default for
  // a POST is 201.
  @HttpCode(Http.Ok)
  @Post(':id/restore')
  restore(@Param('id') id: string) {
    return from(this.householdService.restoreHousehold(id)).pipe(
      map((household) => ({ message: t('success.household.restored', { id }), household })),
    );
  }
}
