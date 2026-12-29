import { Action, ResourceType } from '@bge/database';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { ApiPaginatedEnvelope, DefaultPaginationQueryDto, paginated } from '@bge/shared';
import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { HOUSEHOLD_ROSTER_DESCRIPTION } from './constants/household.constants';
import { HouseholdService } from './household.service';

/**
 * Another user's households, addressed under that user (#485), the way their
 * lists (#1241) and their collection (#514) are.
 *
 * Its own class rather than a handler on `UserController`: that would make the
 * user lib import this one, and feature libs don't import each other.
 *
 * Must stay out of the response cache. The rows are someone else's and the
 * viewer's access to them can change without the viewer doing anything: an
 * unfriending, a member leaving, or a household narrowing its reach would
 * otherwise go unseen for the cache TTL.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('households')
@UseGuards(PoliciesGuard)
@Controller('users/:id/households')
export class UserHouseholdsController {
  constructor(private readonly householdService: HouseholdService) {}

  @ApiOperation({
    summary: "List another user's households",
    description:
      'The live households the user is a member of that you may read, such as the ones you are a member of ' +
      'too and the ones whose reach admits you as a friend of one of their members. A membership is listed only ' +
      'when you may read the household and its members both, so a household whose roster you may not read is ' +
      'left out (#1837). A user who shows you none, or an id that names no user, gives an empty page, not an ' +
      'error. So does a user whose profile is closed to you, whatever you share with them, and staff get the same ' +
      '(#1909). The rows are the `GET /households` rows. ' +
      HOUSEHOLD_ROSTER_DESCRIPTION +
      ' Paginated: `?page=` (1-based) and `?limit=`, with the `pagination` envelope `GET /households` ' +
      'carries. An **API key** is additionally floored by its own permissions (effective access is key ∩ ' +
      'owner).',
  })
  @ApiParam({ name: 'id', type: String, description: 'The user whose households to list' })
  @ApiPaginatedEnvelope('households')
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Household))
  @Get()
  getHouseholdsOfUser(@Param('id') userId: string, @Query() pagination: DefaultPaginationQueryDto) {
    return from(this.householdService.getHouseholdsOfUser(userId, pagination)).pipe(
      map((page) => paginated('households', page, pagination, ResourceType.Household)),
    );
  }
}
