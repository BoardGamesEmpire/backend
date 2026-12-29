import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { paginated, PaginatedResponseDto } from '@bge/shared';
import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import {
  CreateGameCollectionDto,
  GameCollectionDto,
  GameCollectionMessageResponseDto,
  GameCollectionResponseDto,
  ListGameCollectionsQueryDto,
  RemoveGameCollectionQueryDto,
  UpdateGameCollectionDto,
} from './dto';
import { GameCollectionService } from './game-collection.service';

/** Swagger model for the paginated list envelope `GET /game-collections` returns. */
const PaginatedGameCollectionResponse = PaginatedResponseDto(GameCollectionDto, 'collections');

@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('game-collections')
// Must stay out of the response cache: the offline-first client writes then
// re-reads to reconcile local state, so a stale read within the cache TTL is a
// correctness bug — not an optimization trade-off.
@UseGuards(PoliciesGuard)
@Controller('game-collections')
export class GameCollectionController {
  constructor(private readonly gameCollectionService: GameCollectionService) {}

  @ApiOperation({
    summary: "List the acting user's game collection",
    description:
      'Paginated: `?page=` (1-based) and `?limit=`, with a `pagination` envelope carrying ' +
      '`total`, `totalPages` and `hasMore`. See #230.',
  })
  @ApiResponse({ status: Http.Ok, type: PaginatedGameCollectionResponse })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.GameCollection))
  @Get()
  getOwnCollection(@Query() query: ListGameCollectionsQueryDto) {
    return from(this.gameCollectionService.listOwn(query)).pipe(
      map((page) => paginated('collections', page, query, ResourceType.GameCollection)),
    );
  }

  @ApiOperation({ summary: 'Get a single collection entry' })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({ status: Http.Ok, type: GameCollectionResponseDto })
  @ApiResponse({ status: Http.NotFound, description: 'Collection entry not found (code COLLECTION_ENTRY_NOT_FOUND)' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.GameCollection))
  @Get(':id')
  getCollectionEntry(@Param('id') id: string) {
    return from(this.gameCollectionService.getById(id)).pipe(map((collection) => ({ collection })));
  }

  @ApiOperation({
    summary: "Add a game or product to the acting user's collection",
    description:
      'Names one platform game or one product, never both. Idempotent on the user, what the entry is for, and the ' +
      'medium. A new entry is created with one copy, described by `copy`. ' +
      'Adding a removed entry again restores it with its play history and one new copy, described by `copy`, ' +
      'and the offers its removal paused in events count again. Adding an entry you still own updates its ' +
      'fields, ignores what `copy` describes and adds no copy, so a repeat adds no second copy while you still ' +
      'own the entry. An add that makes a copy needs a game or product you can read, so an API key also needs ' +
      'a scope that reads it; a repeat that makes none doesn’t. Every add needs permission to create an entry; an ' +
      'entry you already have needs permission to ' +
      'update it too. Send a `clientRequestId` in `copy` to make the retry of an add that makes a copy safe: a repeat answers the entry as it ' +
      'stands, with no new copy, writes none of the fields it sends, and stamps only `lastUpdated`, so `updatedSince` sends the ' +
      'entry again. The copy the add made carries the key in the answer while you still own it. An add that makes ' +
      'no copy, because you still owned the entry, keeps no key, so its repeat is an ordinary add: while you still ' +
      'own the entry it writes the fields it sends again, rating included, and after the entry is removed it ' +
      'acquires the entry again.',
  })
  @ApiResponse({ status: Http.Created, type: GameCollectionMessageResponseDto })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'A condition on a digital copy (code COLLECTION_CONDITION_DIGITAL), a store on a physical copy ' +
      '(code COLLECTION_STORE_PHYSICAL), an acquisition on a day that hasn’t begun anywhere on Earth yet ' +
      '(code COLLECTION_DATE_IN_FUTURE, with `field`), a price in a currency that is not an ISO 4217 code ' +
      '(code COLLECTION_CURRENCY_UNKNOWN), a release of another platform game ' +
      '(code COLLECTION_RELEASE_PLATFORM_MISMATCH), neither or both of `platformGameId` and `productId` ' +
      '(code COLLECTION_ENTRY_ONE_TARGET), a version of a product in place of the product ' +
      '(code COLLECTION_ENTRY_NAMES_VERSION), `playAgain` on a product (code COLLECTION_PLAY_AGAIN_ON_PRODUCT), an ' +
      'edition on a copy of a product (code COLLECTION_RELEASE_NEEDS_GAME), a product version on a copy of a game ' +
      '(code COLLECTION_VERSION_NEEDS_PRODUCT), or a malformed body',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.PaymentRequired,
    description:
      'The collection holds as many entries as the quota allows, and the add would make a new entry or bring a removed ' +
      'one back; nothing is written (code QUOTA_EXCEEDED)',
  })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'Insufficient permissions: no permission to create an entry, which every add needs, or to update the ' +
      'entry you already have for this platform game or product and medium',
  })
  @ApiResponse({
    status: Http.NotFound,
    description:
      'Platform game not found (code PLATFORM_GAME_NOT_FOUND), product not found (code PRODUCT_NOT_FOUND), release not ' +
      'found (code GAME_RELEASE_NOT_FOUND) or product version not found (code PRODUCT_VERSION_NOT_FOUND), including ' +
      'a platform game or release deleted while the add ran, and a game, product or version you can’t read; or the copy names a store that ' +
      'doesn’t exist (code STORE_NOT_FOUND)',
  })
  @ApiResponse({
    status: Http.Conflict,
    description: 'The copy names a store that has been retired (code STORE_RETIRED)',
  })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.GameCollection))
  @Post()
  addToCollection(@Body() createGameCollectionDto: CreateGameCollectionDto) {
    return from(this.gameCollectionService.addToCollection(createGameCollectionDto)).pipe(
      map((collection) => ({ collection, message: t('success.game_collection.added') })),
    );
  }

  @ApiOperation({ summary: 'Update a collection entry (omitted fields preserved, null clears)' })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({ status: Http.Ok, type: GameCollectionMessageResponseDto })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'No field to change, `playAgain` on a product’s entry (code COLLECTION_PLAY_AGAIN_ON_PRODUCT), or a malformed body',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: 'Collection entry not found (code COLLECTION_ENTRY_NOT_FOUND)' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.GameCollection))
  @Patch(':id')
  updateCollectionEntry(@Param('id') id: string, @Body() updateGameCollectionDto: UpdateGameCollectionDto) {
    return from(this.gameCollectionService.update(id, updateGameCollectionDto)).pipe(
      map((collection) => ({ collection, message: t('success.game_collection.updated') })),
    );
  }

  @ApiOperation({
    summary: "Remove a game or product from the acting user's collection",
    description:
      'The entry is marked removed, optionally with a reason, so play history survives, and adding the same ' +
      'game or product back restores it. Each copy you still own is removed with it, dated `removedOn`, or when none is ' +
      'given, today (UTC), or that copy’s acquisition day when it is later, with the same reason. ' +
      'In every event that offers its game, unless the event was deleted, the offer stops counting: ' +
      'nominations of the game that await an outcome pause, and the game leaves the lineup of every date still ahead. ' +
      'The offers stay, and count again when the entry is added back, which resumes the paused nominations.',
  })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({ status: Http.Ok, type: GameCollectionMessageResponseDto })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'A removal date on a day that hasn’t begun anywhere on Earth yet (code COLLECTION_DATE_IN_FUTURE, with `field`), or before a copy ' +
      'you own was acquired (code COLLECTION_DATE_ORDER)',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: 'Collection entry not found (code COLLECTION_ENTRY_NOT_FOUND)' })
  @CheckPolicies((ability) => ability.can(Action.delete, ResourceType.GameCollection))
  @Delete(':id')
  removeFromCollection(@Param('id') id: string, @Query() query: RemoveGameCollectionQueryDto) {
    return from(this.gameCollectionService.remove(id, query)).pipe(
      map((collection) => ({ collection, message: t('success.game_collection.removed') })),
    );
  }
}
