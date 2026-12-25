import { Action, ResourceType } from '@bge/database';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { QuotaResponseDto, QuotaService } from '@bge/quota';
import { DefaultPaginationQueryDto, paginated, PaginatedResponseDto } from '@bge/shared';
import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { HouseholdLivenessGuard, HouseholdPathParam } from '../guards/household-liveness.guard';

/**
 * One household's quotas, split off `GET /quotas` so that list declares its
 * own set (#515). Lives in this lib rather than beside `QuotasController`
 * because it needs the household liveness guard, and `QuotaService` already
 * reaches this lib through `QuotaModule`.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('quotas')
// Liveness first, as on `HouseholdMemberController` (#299): a deleted
// household is 404, whatever quota permission its admins held while it was
// live.
@HouseholdPathParam('householdId')
@UseGuards(HouseholdLivenessGuard, PoliciesGuard)
@Controller('households/:householdId/quotas')
export class HouseholdQuotaController {
  constructor(private readonly quotas: QuotaService) {}

  @ApiOperation({
    summary: 'List the quotas that limit a household',
    description:
      'The household\u2019s own quotas, its members\u2019 quotas, and the default for each resource the household ' +
      'has no quota of its own on. A `scopeId` of `null` marks a default, whose `description`, `createdById` and ' +
      '`updatedById` are always null here. Where `enforced` is false, or a resource has no row, nothing limits ' +
      'this household on it, though server and user quotas still apply. ' +
      'Readable by the household\u2019s owners and admins, by staff and by the Owner. ' +
      'Server, user and default quotas are on `GET /quotas`. ' +
      'Paginated: `?page=` (1-based) and `?limit=`, with a `pagination` envelope carrying `total`, `totalPages` ' +
      'and `hasMore`.',
  })
  @ApiParam({ name: 'householdId', type: String })
  @ApiResponse({ status: Http.Ok, type: PaginatedResponseDto(QuotaResponseDto, 'quotas') })
  @ApiResponse({ status: Http.BadRequest, description: 'A page or limit out of range, or an unknown query parameter' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Not permitted to read this household\u2019s quotas' })
  @ApiResponse({ status: Http.NotFound, description: 'Household not found' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Quota))
  @Get()
  list(@Param('householdId') householdId: string, @Query() query: DefaultPaginationQueryDto) {
    return from(this.quotas.getHouseholdQuotas(householdId, query)).pipe(
      map((page) => paginated('quotas', page, query, ResourceType.Quota)),
    );
  }
}
