import { AuditContextService } from '@bge/actor-context';
import { Action, ResourceType } from '@bge/database';
import { AbilityService, CheckPolicies, PoliciesGuard } from '@bge/permissions';
import type { PluginModuleOptions } from '@bge/plugin';
import { cutText, MODULE_OPTIONS_TOKEN } from '@bge/plugin';
import { PluginRegistryCatalog } from '@bge/plugin-artifacts';
import { resolveLocalizedString } from '@boardgamesempire/plugin-manifest';
import { Controller, Get, Inject, Param, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import {
  PluginRegistryBrowseResponseDto,
  PluginRegistrySourceListResponseDto,
  presentRegistryBrowse,
  presentRegistrySource,
} from './dto';
import { PluginExceptionFilter } from './filters/plugin-exception.filter';

/**
 * The longest registry slug the entries route reads. A slug is far shorter, so
 * a longer path segment is cut before the 404 for an unknown registry echoes
 * it (#1097), the way `GET /plugins/artifacts/:sha256` cuts its checksum.
 */
export const PLUGIN_REGISTRY_SLUG_PARAM_MAX_LENGTH = 128;

/**
 * Browsing the plugin registries a server reads from (#1097): which registry
 * sources there are, and what a registry offers on the release channels a
 * server admin has switched on.
 *
 * A controller of its own rather than routes under `/plugins`, which a plugin
 * slugged `registries` would own: `GET /plugins/:slug` answers for any one
 * segment under `/plugins`, as `plugin-activity` found.
 *
 * The coarse `manage:plugin` gate is the edge's; the catalog behind it checks
 * the actor is a server admin before it reads or fetches anything. The actor
 * comes from CLS and never from the request. Both routes stay out of the
 * response cache, the way `GET /plugins/artifacts/:sha256` does: the answer
 * follows the registry's index and the enabled release channels as they are
 * now.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@UseGuards(PoliciesGuard)
@UseFilters(PluginExceptionFilter)
@ApiTags('plugins')
@Controller('plugin-registries')
export class PluginRegistriesController {
  constructor(
    private readonly catalog: PluginRegistryCatalog,
    private readonly abilityService: AbilityService,
    private readonly auditContext: AuditContextService,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  @ApiOperation({
    summary: 'List the plugin registries this server reads from',
    description:
      'Every registry source, the official one first. Each says when the server last read its index and, if ' +
      'the last attempt failed, the failure code. Nothing is fetched to answer this.',
  })
  @ApiResponse({ status: Http.Ok, type: PluginRegistrySourceListResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @Get()
  list() {
    return from(this.catalog.listSources(this.abilityService.getActingUserId())).pipe(
      map((sources) => ({ sources: sources.map(presentRegistrySource) })),
    );
  }

  @ApiOperation({
    summary: "Browse a plugin registry's entries",
    description:
      "Reads the registry's index now and lists every valid entry, each with its newest release on a release " +
      'channel this server has switched on, or with no release and the channels it does have releases on. ' +
      'A deprecated entry is flagged and can still be installed. Release channels are `Stable`, `Beta` and ' +
      '`Dev`. To install, post the entry to `POST /plugins/artifacts` with the registry, the plugin and the version.',
  })
  @ApiResponse({ status: Http.Ok, type: PluginRegistryBrowseResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.NotFound,
    description: 'This server has no registry with that slug (PLUGIN_REGISTRY_SOURCE_NOT_FOUND)',
  })
  @ApiResponse({
    status: Http.BadGateway,
    description:
      "The registry's index could not be read: PLUGIN_REGISTRY_UNREACHABLE (`reason` says why, " +
      '`upstreamStatus` is the status it answered with), PLUGIN_REGISTRY_INDEX_MALFORMED, ' +
      'PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED, or PLUGIN_REGISTRY_IDENTITY_MISMATCH (the index names another ' +
      'registry, `indexSlug`). Installing from a link or a file still works.',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  // Out of the response cache: a browse right after switching a release channel on must show it.
  @Get(':registrySlug/entries')
  entries(@Param('registrySlug') registrySlug: string) {
    const { defaultLocale } = this.options;
    const locale = this.auditContext.getLocale() ?? defaultLocale;
    const asked = cutText(registrySlug, PLUGIN_REGISTRY_SLUG_PARAM_MAX_LENGTH);

    return from(this.catalog.browse(asked, this.abilityService.getActingUserId())).pipe(
      map((browse) =>
        presentRegistryBrowse(browse, (value) => resolveLocalizedString(value, { locale, defaultLocale })),
      ),
    );
  }
}
