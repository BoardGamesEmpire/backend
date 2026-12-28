import { AuditContextService } from '@bge/actor-context';
import { Action, ResourceType } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { AbilityService, CheckPolicies, PoliciesGuard } from '@bge/permissions';
import type { PluginModuleOptions } from '@bge/plugin';
import { cutText, MODULE_OPTIONS_TOKEN } from '@bge/plugin';
import { PluginRegistryCatalog, PluginRegistrySourceService } from '@bge/plugin-artifacts';
import type { LocalizedString } from '@boardgamesempire/plugin-manifest';
import { resolveLocalizedString } from '@boardgamesempire/plugin-manifest';
import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import {
  AddPluginRegistrySourceDto,
  PluginRegistryAllEntriesResponseDto,
  PluginRegistryBrowseResponseDto,
  PluginRegistrySourceListResponseDto,
  PluginRegistrySourceResponseDto,
  presentRegistryBrowse,
  presentRegistryBrowseOutcomes,
  presentRegistrySource,
  RemovePluginRegistrySourceResponseDto,
  UpdatePluginRegistrySourceDto,
} from './dto';
import { PluginExceptionFilter } from './filters/plugin-exception.filter';
import { canManageEveryPlugin } from './policies/manage-every-plugin.policy';

/**
 * The longest registry slug a route reads from its path. A slug is far shorter,
 * so a longer path segment is cut before the 404 for an unknown registry echoes
 * it (#1097), the way `GET /plugins/artifacts/:sha256` cuts its checksum.
 */
export const PLUGIN_REGISTRY_SLUG_PARAM_MAX_LENGTH = 128;

const REGISTRY_SLUG_PARAM = { name: 'registrySlug', description: "The registry source's slug" };

const REGISTRY_NOT_FOUND = 'This server has no registry with that slug (PLUGIN_REGISTRY_SOURCE_NOT_FOUND)';

const REGISTRY_NOT_READ =
  "The registry's index could not be read: PLUGIN_REGISTRY_UNREACHABLE (`reason` says why, " +
  '`upstreamStatus` is the status it answered with), PLUGIN_REGISTRY_INDEX_MALFORMED, ' +
  'PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED, or PLUGIN_REGISTRY_IDENTITY_MISMATCH (the index names another ' +
  'registry, `indexSlug`). Installing from a link or a file still works.';

const cutSlug = (registrySlug: string): string => cutText(registrySlug, PLUGIN_REGISTRY_SLUG_PARAM_MAX_LENGTH);

/**
 * The plugin registries a server reads from (#1097, #1101): which registry
 * sources there are, what they offer on their enabled release channels, and a
 * server admin's adding, changing and removing of them.
 *
 * A controller of its own rather than routes under `/plugins`, which a plugin
 * slugged `registries` would own: `GET /plugins/:slug` answers for any one
 * segment under `/plugins`, as `plugin-activity` found.
 *
 * The edge gates the reads on `manage:plugin`, and the changes on managing
 * every plugin, since a registry source belongs to none. The catalog and the
 * source service behind it check the actor is a server admin before they read,
 * fetch or write anything. The actor comes from CLS and never from the request. The
 * reads stay out of the response cache, the way
 * `GET /plugins/artifacts/:sha256` does: the answer follows each registry's
 * index and the enabled release channels as they are now.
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
    private readonly sources: PluginRegistrySourceService,
    private readonly abilityService: AbilityService,
    private readonly auditContext: AuditContextService,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  @ApiOperation({
    summary: 'List the plugin registries this server reads from',
    description:
      'Every registry source, the official one first, switched-off ones too. Each says when the server last ' +
      'read its index and, if the last attempt failed, the failure code. Nothing is fetched to answer this.',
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
    summary: 'Browse the entries of every plugin registry',
    description:
      "Reads every switched-on registry's index now and lists their entries together, each naming its registry, " +
      'with the releases on the release channels enabled for that registry, and those on ' +
      "an installed plugin's extra release channels. Two registries listing one plugin " +
      'give two entries. A registry that cannot be read is listed with why and never fails the read: the ' +
      'answer is 200 even when every registry failed. To install, post the entry to `POST /plugins/artifacts` ' +
      'with the registry, the plugin, the version and, if it matters, the release channel.',
  })
  @ApiResponse({ status: Http.Ok, type: PluginRegistryAllEntriesResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @Get('entries')
  allEntries() {
    const text = this.textForRequest();

    return from(this.catalog.browseAll(this.abilityService.getActingUserId())).pipe(
      map((outcomes) => presentRegistryBrowseOutcomes(outcomes, text)),
    );
  }

  @ApiOperation({
    summary: "Browse a plugin registry's entries",
    description:
      "Reads the registry's index now and lists every valid entry with all its releases, one for each release " +
      'channel it has one on. That includes channels that are not enabled, each marked, so a server admin can ' +
      'look before switching one on. A switched-off registry can be browsed here too. A deprecated entry is ' +
      'flagged and can still be installed. Release channels are `Stable`, `Beta` and `Dev`. To install, post ' +
      'the entry to `POST /plugins/artifacts` with the registry, the plugin, the version and, if it matters, ' +
      'the release channel.',
  })
  @ApiParam(REGISTRY_SLUG_PARAM)
  @ApiResponse({ status: Http.Ok, type: PluginRegistryBrowseResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: REGISTRY_NOT_FOUND })
  @ApiResponse({ status: Http.BadGateway, description: REGISTRY_NOT_READ })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  // Out of the response cache: a browse right after switching a release channel on must show it.
  @Get(':registrySlug/entries')
  entries(@Param('registrySlug') registrySlug: string) {
    const text = this.textForRequest();

    return from(this.catalog.browse(cutSlug(registrySlug), this.abilityService.getActingUserId())).pipe(
      map((browse) => presentRegistryBrowse(browse, text)),
    );
  }

  @ApiOperation({
    summary: 'Add a plugin registry',
    description:
      'Adds the registry whose index is at `indexUrl`. The server reads it first: the source takes its slug ' +
      'and name from the index, and an index that cannot be read adds nothing. A registry on a private network ' +
      'needs its address allowed in the outbound HTTP policy. The addition is audited.',
  })
  @ApiResponse({ status: Http.Created, type: PluginRegistrySourceResponseDto })
  @ApiResponse({ status: Http.BadRequest, description: 'indexUrl is not an http or https address' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.Conflict,
    description: "A registry source already has the index's slug (PLUGIN_REGISTRY_SOURCE_SLUG_TAKEN)",
  })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    description: 'The address holds a user name or password (PLUGIN_REGISTRY_SOURCE_ADDRESS)',
  })
  @ApiResponse({ status: Http.BadGateway, description: REGISTRY_NOT_READ })
  @CheckPolicies(canManageEveryPlugin)
  @Post()
  add(@Body() dto: AddPluginRegistrySourceDto) {
    return from(this.sources.add({ actorId: this.abilityService.getActingUserId(), indexUrl: dto.indexUrl })).pipe(
      map(presentRegistrySource),
    );
  }

  @ApiOperation({
    summary: 'Switch a plugin registry on or off, or change its release channels',
    description:
      'Send `enabled`, `releaseChannels`, or both. The official registry can be changed like any other. A ' +
      'change that changes nothing answers the source as it stands and is not audited.',
  })
  @ApiParam(REGISTRY_SLUG_PARAM)
  @ApiResponse({ status: Http.Ok, type: PluginRegistrySourceResponseDto })
  @ApiResponse({ status: Http.BadRequest, description: 'No field sent (code NOTHING_TO_UPDATE), or a bad value' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: REGISTRY_NOT_FOUND })
  @CheckPolicies(canManageEveryPlugin)
  @Patch(':registrySlug')
  update(@Param('registrySlug') registrySlug: string, @Body() dto: UpdatePluginRegistrySourceDto) {
    const { enabled, releaseChannels } = dto;
    if (enabled === undefined && releaseChannels === undefined) {
      throw new CodedHttpException(Http.BadRequest, 'NOTHING_TO_UPDATE', t('common.at_least_one_field'));
    }

    return from(
      this.sources.update({
        actorId: this.abilityService.getActingUserId(),
        registrySlug: cutSlug(registrySlug),
        ...(enabled === undefined ? {} : { enabled }),
        ...(releaseChannels === undefined ? {} : { releaseChannels }),
      }),
    ).pipe(map(presentRegistrySource));
  }

  @ApiOperation({
    summary: 'Remove a plugin registry',
    description:
      'Removes a registry source. The plugins installed from it stay installed, and the answer lists them. The ' +
      'official registry cannot be removed; switch it off instead. The removal is audited.',
  })
  @ApiParam(REGISTRY_SLUG_PARAM)
  @ApiResponse({ status: Http.Ok, type: RemovePluginRegistrySourceResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: REGISTRY_NOT_FOUND })
  @ApiResponse({
    status: Http.Conflict,
    description: 'The official registry cannot be removed (PLUGIN_REGISTRY_SOURCE_OFFICIAL)',
  })
  @CheckPolicies(canManageEveryPlugin)
  @Delete(':registrySlug')
  remove(@Param('registrySlug') registrySlug: string) {
    return from(
      this.sources.remove({ actorId: this.abilityService.getActingUserId(), registrySlug: cutSlug(registrySlug) }),
    );
  }

  /** Resolves a registry's localized text in the request's locale. */
  private textForRequest(): (value: LocalizedString) => string {
    const { defaultLocale } = this.options;
    const locale = this.auditContext.getLocale() ?? defaultLocale;

    return (value) => resolveLocalizedString(value, { locale, defaultLocale });
  }
}
