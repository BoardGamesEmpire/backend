import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import { ListStoresQueryDto } from './dto/list-stores.query.dto';
import { ListStoresResponseDto } from './dto/store.dto';
import { StoreService } from './store.service';

/**
 * The stores a digital copy can come from (#933). The class carries no guard
 * and no `AllowAnonymous`, so each route states its own: the read is open to
 * anyone, and each admin write binds `PoliciesGuard` with its `CheckPolicies`.
 */
@ApiTags('stores')
@Controller('stores')
export class StoreController {
  constructor(private readonly stores: StoreService) {}

  /**
   * The store list is installation data with no permissioned resource behind
   * it, like `GET /languages`, so it is open to anyone, signed in or not, and
   * declares no list scope: it isn't a paginated envelope, which is what a
   * scope declaration guards.
   *
   * Never cached. An admin's rename or retirement must show on the next read,
   * and the table is a handful of rows.
   */
  @ApiOperation({
    summary: 'List stores',
    description:
      'Needs no sign-in. A to Z by name, ignoring case. Retired stores are left out unless ' +
      '`?includeRetired=true`. Not paginated: the list is short and curated by server admins.',
  })
  @ApiOkResponse({ type: ListStoresResponseDto })
  @ApiResponse({ status: Http.BadRequest, description: 'An unknown query parameter' })
  @AllowAnonymous()
  @Get()
  async list(@Query() query: ListStoresQueryDto): Promise<ListStoresResponseDto> {
    return { stores: await this.stores.list(query) };
  }
}
