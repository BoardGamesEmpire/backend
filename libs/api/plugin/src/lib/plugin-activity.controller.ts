import { CheckPolicies, PoliciesGuard, ScopeComposer } from '@bge/permissions';
import { PluginActivityReader } from '@bge/plugin';
import { Controller, Get, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { PluginActivitySnapshotListResponseDto } from './dto';
import { PluginExceptionFilter } from './filters/plugin-exception.filter';
import { canReadServerPlugins, serverPluginCeiling } from './policies/read-server-plugins.policy';

/**
 * The plugin activity snapshot (#67): every installed plugin with its last day
 * of activity and whether it is degraded.
 *
 * A controller of its own rather than `GET /plugins/activity`, which a plugin
 * slugged `activity` would own: `GET /plugins/:slug` answers for any one
 * segment under `/plugins`.
 *
 * It reads what the server list reads, so it is gated and bounded as the list
 * is: {@link canReadServerPlugins}, and the list's ceiling,
 * {@link serverPluginCeiling}. A key scoped to one plugin sees that plugin
 * alone. The totals sum every consent unit and never name a
 * household or user.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@UseGuards(PoliciesGuard)
@UseFilters(PluginExceptionFilter)
@ApiTags('plugins')
@Controller('plugin-activity')
export class PluginActivityController {
  constructor(
    private readonly activityReader: PluginActivityReader,
    private readonly scopeComposer: ScopeComposer,
  ) {}

  @ApiOperation({
    summary: 'Every installed plugin with its last day of activity',
    description:
      'For each installed plugin, sorted by slug: each counter summed over the last day across every consent ' +
      'unit (read from hourly buckets, so up to 25 hours); the number of features off on the Server unit ' +
      'because a permission they need was refused or is still waiting on a decision; `manifestUnreadable`, ' +
      "true when its stored plugin manifest can't be read, so its features can't be counted; and `degraded`, " +
      "true when a feature is off or its plugin manifest can't be read. Uninstalled plugins are left out.",
  })
  @ApiResponse({ status: Http.Ok, type: PluginActivitySnapshotListResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies(canReadServerPlugins)
  // Must stay out of the response cache: counts flushed since the last read
  // must be visible on the next one, and so must a consent decision that
  // changes `degraded` (#67).
  @Get()
  snapshot() {
    return from(this.activityReader.snapshot(serverPluginCeiling(this.scopeComposer))).pipe(
      map((plugins) => ({ plugins })),
    );
  }
}
