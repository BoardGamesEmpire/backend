import { Action, ResourceType } from '@bge/database';
import { AbilityService, CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { Http } from '@status/codes';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import { CreateStoreDto, STORE_NAME_MAX_LENGTH, STORE_SITE_URL_MAX_LENGTH } from './dto/create-store.dto';
import { ListStoresQueryDto } from './dto/list-stores.query.dto';
import { ListStoresResponseDto, StoreResponseDto } from './dto/store.dto';
import { UpdateStoreDto } from './dto/update-store.dto';
import { StoreService } from './store.service';

/** The path parameter every write on one store takes. */
const STORE_ID_PARAM = { name: 'id', type: String, description: 'The store id' } as const;

const NAME_TAKEN = 'Another store has the name, ignoring case (code STORE_NAME_TAKEN)';
const NOT_FOUND = 'No store has that id (code STORE_NOT_FOUND)';
const INVALID_FIELDS =
  `A name empty or longer than ${STORE_NAME_MAX_LENGTH} characters once trimmed; a site address that isn’t ` +
  `https, carries a user name or password, or is longer than ${STORE_SITE_URL_MAX_LENGTH} characters; or an ` +
  'unknown field';
const ADD_INVALID_FIELDS = `${INVALID_FIELDS}; or a clientRequestId that is blank or too long`;

/**
 * The stores a digital copy can come from (#933). The class carries no guard
 * and no `AllowAnonymous`, so each route states its own: the read is open to
 * anyone, and each server admin write binds `PoliciesGuard` with its
 * `CheckPolicies`. The global auth guard only signs a requester in: without
 * `PoliciesGuard` on a write, any signed-in user would pass.
 *
 * A store is retired, never deleted, so there is no delete route.
 */
@ApiTags('stores')
@Controller('stores')
export class StoreController {
  constructor(
    private readonly stores: StoreService,
    private readonly abilityService: AbilityService,
  ) {}

  /**
   * The store list is server data with no permissioned resource behind it,
   * like `GET /languages`, so it is open to anyone, signed in or not, and
   * declares no list scope: it isn't a paginated envelope, which is what a
   * scope declaration guards.
   *
   * Not marked `@CacheResponse()`, so the server never caches it: a server
   * admin's rename or retirement must show on the next read, and the table is
   * a handful of rows (#933). It sends no `Cache-Control`, like the API's other
   * plain reads; with a strong ETag and no `Last-Modified`, a browser has
   * nothing to cache it heuristically by.
   */
  @ApiOperation({
    summary: 'List stores',
    description:
      'Needs no sign-in. A to Z by name, ignoring case. Retired stores are left out unless ' +
      '`?includeRetired=true`, which also needs no sign-in. Not paginated: the list is short and curated by server admins.',
  })
  @ApiOkResponse({ type: ListStoresResponseDto })
  @ApiResponse({ status: Http.BadRequest, description: 'An unknown query parameter' })
  @AllowAnonymous()
  @Get()
  async list(@Query() query: ListStoresQueryDto): Promise<ListStoresResponseDto> {
    return { stores: await this.stores.list(query) };
  }

  @ApiOperation({
    summary: 'Add a store',
    description:
      'Adds a store a digital copy can come from. Its name must differ from every other store’s, ignoring ' +
      'case. An add sent again with the same `clientRequestId` answers the store it made; without one, a ' +
      'repeated add is refused with STORE_NAME_TAKEN. Needs `create:store`, which server admins hold. Each ' +
      'add is audited once.',
  })
  @ApiBearerAuth()
  @ApiSecurity('api_key')
  @ApiCreatedResponse({ type: StoreResponseDto, description: 'The store added: `{ store }`.' })
  @ApiResponse({ status: Http.BadRequest, description: ADD_INVALID_FIELDS })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.Conflict, description: NAME_TAKEN })
  @UseGuards(PoliciesGuard)
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.Store))
  @Post()
  async create(@Body() dto: CreateStoreDto): Promise<StoreResponseDto> {
    return { store: await this.stores.create(this.abilityService.getActingUserId(), dto) };
  }

  @ApiOperation({
    summary: 'Rename a store or change its site address',
    description:
      'Changes a store’s name, its site address, or both; null removes the site address. Send at least one ' +
      'field. A new name must differ from every other store’s, ignoring case. An edit that changes nothing ' +
      'answers the store as it stands and is not audited. Needs `update:store`, which server admins hold. ' +
      'Each change is audited.',
  })
  @ApiBearerAuth()
  @ApiSecurity('api_key')
  @ApiParam(STORE_ID_PARAM)
  @ApiOkResponse({ type: StoreResponseDto, description: 'The store as it now stands: `{ store }`.' })
  @ApiResponse({ status: Http.BadRequest, description: `No field sent (code NOTHING_TO_UPDATE); ${INVALID_FIELDS}` })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: NOT_FOUND })
  @ApiResponse({ status: Http.Conflict, description: NAME_TAKEN })
  @UseGuards(PoliciesGuard)
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.Store))
  @Patch(':id')
  async update(@Param('id') id: string, @Body() dto: UpdateStoreDto): Promise<StoreResponseDto> {
    return { store: await this.stores.update(id, dto) };
  }

  /** Answers 200: a retirement changes the store, it doesn't create a resource (#933). */
  @ApiOperation({
    summary: 'Retire a store',
    description:
      'Retires a store, so it can no longer be newly chosen for a copy; the copies that name it keep it, and ' +
      'the store list leaves it out unless asked. A store is retired, never deleted. Retiring a retired store ' +
      'answers it as it stands and changes nothing, so a retry is safe. Needs `update:store`, which server ' +
      'admins hold. Each retirement is audited.',
  })
  @ApiBearerAuth()
  @ApiSecurity('api_key')
  @ApiParam(STORE_ID_PARAM)
  @ApiOkResponse({
    type: StoreResponseDto,
    description: 'The store, retired, or as it stands when it was retired already: `{ store }`.',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: NOT_FOUND })
  @UseGuards(PoliciesGuard)
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.Store))
  @HttpCode(Http.Ok)
  @Post(':id/retirement')
  async retire(@Param('id') id: string): Promise<StoreResponseDto> {
    return { store: await this.stores.retire(id) };
  }

  @ApiOperation({
    summary: 'Bring back a retired store',
    description:
      'Brings a retired store back, so it can be chosen for a copy again. Bringing back a store that isn’t ' +
      'retired answers it as it stands and changes nothing, so a retry is safe. Needs `update:store`, which ' +
      'server admins hold. Each one is audited.',
  })
  @ApiBearerAuth()
  @ApiSecurity('api_key')
  @ApiParam(STORE_ID_PARAM)
  @ApiOkResponse({
    type: StoreResponseDto,
    description: 'The store, no longer retired, or as it stands when it wasn’t retired: `{ store }`.',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: NOT_FOUND })
  @UseGuards(PoliciesGuard)
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.Store))
  @Delete(':id/retirement')
  async restore(@Param('id') id: string): Promise<StoreResponseDto> {
    return { store: await this.stores.restore(id) };
  }
}
