import { Action, QuotaScope, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import {
  isQuotaResource,
  ListQuotasQueryDto,
  QuotaResponseDto,
  QuotaService,
  SetQuotaDto,
  toPublicScopeId,
} from '@bge/quota';
import { paginated, PaginatedResponseDto } from '@bge/shared';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseEnumPipe,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';

/**
 * Admin surface for operational caps. Server admins manage any row; household
 * admins are narrowed by CASL to their own household's `HouseholdMember` rows
 * (manage). A household's quotas are read on `GET /households/:householdId/quotas`
 * (`HouseholdQuotaController`), not here. A `:scopeId` of `*` addresses the
 * type-level default for the scope.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('quotas')
@UseGuards(PoliciesGuard)
@Controller('quotas')
export class QuotasController {
  constructor(private readonly quotas: QuotaService) {}

  @ApiOperation({
    summary: 'List server, user and default quotas you can read',
    description:
      'Every quota that belongs to no household: server quotas, per-user quotas and the default ' +
      'quotas (`scopeId` of `null`). A household\u2019s own and per-member quotas are listed on ' +
      '`GET /households/{householdId}/quotas` instead, with the defaults that limit it, so a household owner or ' +
      'admin gets an empty list here. `scope` and `resource` each narrow the list to one value. Paginated: ' +
      '`?page=` (1-based) and `?limit=`, with a `pagination` envelope carrying `total`, `totalPages` and `hasMore`.',
  })
  @ApiResponse({ status: Http.Ok, type: PaginatedResponseDto(QuotaResponseDto, 'quotas') })
  @ApiResponse({
    status: Http.BadRequest,
    description: 'An unknown scope or resource, a page or limit out of range, or an unknown query parameter',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Quota))
  @Get()
  list(@Query() query: ListQuotasQueryDto) {
    return from(this.quotas.getQuotas(query)).pipe(map((page) => paginated('quotas', page, query, ResourceType.Quota)));
  }

  @ApiOperation({ summary: 'Create or update a quota (partial — only provided fields change)' })
  @ApiParam({ name: 'scope', enum: QuotaScope })
  @ApiParam({ name: 'scopeId', description: 'Instance id, or "*" for the type-level default' })
  @ApiParam({ name: 'resource', description: 'A registered quota resource key' })
  @ApiResponse({ status: Http.Ok, description: 'Quota set' })
  @ApiResponse({ status: Http.BadRequest, description: 'Unknown resource or incoherent scope target' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Quota))
  @Patch(':scope/:scopeId/:resource')
  set(
    @Param('scope', new ParseEnumPipe(QuotaScope)) scope: QuotaScope,
    @Param('scopeId') scopeId: string,
    @Param('resource') resource: string,
    @Body() dto: SetQuotaDto,
  ) {
    if (!isQuotaResource(resource)) {
      throw new BadRequestException(t('errors.quota.unknown_resource', { resource }));
    }

    const publicScopeId = toPublicScopeId(scopeId);
    return from(this.quotas.setQuota(scope, publicScopeId, resource, dto)).pipe(
      map((quota) => ({ message: t('success.quota.set'), quota })),
    );
  }
}
