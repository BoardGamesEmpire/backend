import { AuditContextService, SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import type { Plugin } from '@bge/database';
import { Action, ResourceType, roleLoading } from '@bge/database';
import { SupportedLocalesService, t } from '@bge/i18n';
import { AbilityService, CheckPolicies, PoliciesGuard, ScopeComposer } from '@bge/permissions';
import type { PluginSecretStatus } from '@bge/plugin';
import {
  PluginActivityNotFoundError,
  PluginActivityReader,
  PluginConsentPresentationNotFoundError,
  PluginConsentPresentationService,
  PluginFeatureStateNotFoundError,
  PluginFeatureStateService,
  PluginInventoryNotFoundError,
  PluginInventoryService,
  PluginLifecycleNotFoundError,
  PluginLifecycleService,
  PluginServerConsentActService,
  PluginUnitPluginNotFoundError,
  PluginUpdateNoPendingError,
  PluginUpdatePluginNotFoundError,
  PluginUpdateService,
  restartProcessRoles,
} from '@bge/plugin';
import type { PluginArtifactStagingResult, PluginCheckNowResult } from '@bge/plugin-artifacts';
import {
  PluginArtifactStager,
  PluginRegistryCatalog,
  PluginUpdateCheckScheduler,
  PluginUpdateSettingsService,
} from '@bge/plugin-artifacts';
import { paginated, PaginatedResponseDto } from '@bge/shared';
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map, mergeMap } from 'rxjs/operators';
import { consentActLocale } from './consent-act-locale';
import {
  actSummary,
  ApprovePluginUpdateDto,
  ApprovePluginUpdateResponseDto,
  ListPluginsQueryDto,
  PluginActivityQueryDto,
  pluginActivityQueryOf,
  PluginActivityReadResponseDto,
  PluginInventoryDetailResponseDto,
  PluginInventoryEntryDto,
  PluginManifestRefusalDto,
  PluginRowResponseDto,
  PluginSettingsRefusalDto,
  PluginSettingsResponseDto,
  PluginUninstallResponseDto,
  PluginUpdateCheckResponseDto,
  RegistryWarningDto,
  RejectPluginUpdateDto,
  ReviewConsentDto,
  SENT_SECRET_ISSUE_KEYWORDS_TEXT,
  serverConsentActResponse,
  ServerConsentActResponseDto,
  SetPluginExecutionModeDto,
  SetPluginReleaseChannelsDto,
  SetPluginUpdateCheckDto,
  StagePluginUpdateDto,
  StagePluginUpdateResponseDto,
  ToggleConsentDto,
  UninstallPluginDto,
  UpdatePluginConfigDto,
} from './dto';
import { PluginExceptionFilter } from './filters/plugin-exception.filter';
import { presentManifestWarnings } from './issues/manifest-issue.presentation';
import { PLUGIN_ACTIVITY_RANGE_DESCRIPTION, PLUGIN_ACTIVITY_RANGE_REFUSED_RESPONSE } from './plugin-activity.openapi';
import { canReadServerPlugins, SERVER_PLUGIN_COLUMN, serverPluginCeiling } from './policies/read-server-plugins.policy';
import { presentRegistryWarning } from './registry-warning.presentation';

const PaginatedPluginsResponse = PaginatedResponseDto(PluginInventoryEntryDto, 'plugins');

/**
 * What "check now" says (#1099). A release on offer is said first; otherwise a
 * problem with a source, since "none found" would read as up to date.
 */
const checkNowMessage = (slug: string, { outcome, updateCheck }: PluginCheckNowResult) => {
  if (outcome === 'superseded') {
    return t('success.plugin.update_check_superseded', { slug });
  }

  if (updateCheck.available !== null) {
    return t('success.plugin.update_check_available', { slug, version: updateCheck.available.version });
  }

  return updateCheck.problems.length > 0
    ? t('success.plugin.update_check_incomplete', { slug })
    : t('success.plugin.update_check_none', { slug });
};

/**
 * Server-level plugin lifecycle (#59 Phase C4, #320): the admin's
 * enable/disable switch, the server config write, the execution mode
 * override (#197), and uninstall. Plugins
 * are addressed by slug at the HTTP edge; toggles are POST verb sub-paths
 * per house style, and uninstall is a POST rather than a DELETE because the
 * resource stays as an uninstalled plugin (410 afterward) instead of disappearing — and
 * `purgeData` belongs in a body, which DELETE should not carry.
 *
 * The coarse `manage:plugin` CASL gate lives here; the service seam
 * re-verifies the acting user's server-admin authority and owns every domain
 * rule. The seam never sees an API key, so a key's scope is checked here. The
 * reads gate on {@link canReadServerPlugins} rather than a bare type check,
 * which every user's identity-column grant would pass. Actor
 * identity is resolved from CLS at this edge and passed into the runtime
 * input — never read from a request body.
 *
 * A type-level gate passes a key's rule whatever plugin it names, and the
 * services read by slug alone. So each route addressed by slug first resolves
 * its slug under the actor's ceiling, `read` for the reads and `manage` for
 * the writes, and answers a slug outside it as not installed (#789, #978): a
 * key scoped to one plugin reads and writes that plugin and no other.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@UseGuards(PoliciesGuard)
@UseFilters(PluginExceptionFilter)
@ApiTags('plugins')
@Controller('plugins')
export class PluginsController {
  constructor(
    private readonly lifecycle: PluginLifecycleService,
    private readonly abilityService: AbilityService,
    private readonly updates: PluginUpdateService,
    private readonly presentation: PluginConsentPresentationService,
    private readonly featureState: PluginFeatureStateService,
    private readonly inventory: PluginInventoryService,
    private readonly serverConsentActs: PluginServerConsentActService,
    private readonly auditContext: AuditContextService,
    private readonly scopeComposer: ScopeComposer,
    private readonly supportedLocales: SupportedLocalesService,
    private readonly stager: PluginArtifactStager,
    private readonly activityReader: PluginActivityReader,
    private readonly catalog: PluginRegistryCatalog,
    private readonly updateSettings: PluginUpdateSettingsService,
    private readonly updateChecks: PluginUpdateCheckScheduler,
  ) {}

  // ─── Installed-plugin inventory (#354) ────────────────────────────────────

  @ApiOperation({
    summary: 'List the plugins installed on this server',
    description:
      "The plugin management screen's first read, and the only plugin read that answers before a slug is known: " +
      'installed set, server enablement, restart-required and staged-update state, and where each plugin ' +
      'artifact came from. Paginated per #230 — `?page=` (1-based) and `?limit=`, with a `pagination` ' +
      'envelope. Uninstalled plugins are excluded unless `?includeUninstalled=true`. A plugin whose stored ' +
      'manifest cannot be read is still listed, marked `manifestUnreadable` with its localized fields null, ' +
      'rather than failing the page.',
  })
  @ApiResponse({ status: Http.Ok, type: PaginatedPluginsResponse })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies(canReadServerPlugins)
  // Must stay out of the response cache: read immediately after the lifecycle
  // writes that change it, which must be visible on the re-read.
  @Get()
  list(@Query() query: ListPluginsQueryDto) {
    return from(
      this.inventory.listForServer(query, serverPluginCeiling(this.scopeComposer), {
        includeUninstalled: query.includeUninstalled,
        locale: this.auditContext.getLocale() ?? undefined,
      }),
    ).pipe(map((page) => paginated('plugins', page, query, ResourceType.Plugin)));
  }

  // ─── Consent surface (#322): Server scope ──────────────────────────────────

  @ApiOperation({
    summary: "Present the active manifest's consent surface for the Server unit",
    description:
      "The server admin's consent surface: every check the active manifest requests — riskLevel, required, " +
      'consentScope, localized reason, feature binding, and its decision state from this viewpoint (unit-scope ' +
      "checks read 'per-unit') — plus the localized features[] the checks group under.",
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @CheckPolicies(canReadServerPlugins)
  // Must stay out of the response cache: it exists to be read right before a
  // consent act, and the act's writes must be visible on the re-read.
  @Get(':slug/consent')
  consentPresentation(@Param('slug') slug: string) {
    return from(
      this.assertUnderCeiling(slug, Action.read, PluginConsentPresentationNotFoundError).then(() =>
        this.presentation.presentForUnitBySlug(slug, SERVER_PLUGIN_UNIT, this.auditContext.getLocale() ?? undefined),
      ),
    ).pipe(map((presentation) => ({ presentation })));
  }

  // ─── Server consent acts (#1336) ───────────────────────────────────────────
  // A toggle and a review are each one recorded consent act for the Server
  // unit. Each answers 200 whether or not it changed anything (changed: false
  // and act: null when it did not), so repeating one is safe. Neither reads
  // the Server switch: consenting before the plugin is switched on is a
  // legitimate order.

  @ApiOperation({
    summary: 'Grant or refuse one optional server-scope requested permission',
    description:
      'One consent act for the Server unit that changes the answer to one optional requested permission the ' +
      "server decides, as the active manifest's consent surface (GET …/consent) showed it. A required " +
      'permission cannot be toggled: the server admin refuses one by switching the plugin off or uninstalling ' +
      'it. Repeating the current answer answers changed: false.',
  })
  @ApiResponse({ status: Http.Ok, type: ServerConsentActResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'You are not a server admin' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'The plugin was uninstalled' })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'PLUGIN_CONSENT_ACT_STALE: the plugin or the permission risk changed since the consent surface was read; ' +
      'read it again and answer again. PLUGIN_CONSENT_ACT_UNGRANTABLE: the permission cannot be granted.',
  })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    description:
      'PLUGIN_CONSENT_ACT_ANSWER: the permission is not requested, is required, or is not decided by the ' +
      'server (rule says which). PLUGIN_CONSENT_ACT_LOCALE: locale is not one this server supports. Also a body ' +
      'that fails validation.',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @HttpCode(Http.Ok)
  @Post(':slug/consent/toggle')
  toggleConsent(@Param('slug') slug: string, @Body() dto: ToggleConsentDto) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginUnitPluginNotFoundError).then(() =>
        this.serverConsentActs.toggle({
          slug,
          actorId: this.abilityService.getActingUserId(),
          manifestSha256: dto.manifestSha256,
          answers: [dto.answer],
          locale: this.presentationLocale(dto.locale),
        }),
      ),
    ).pipe(map((result) => serverConsentActResponse(t('success.plugin.server_consent_toggled', { slug }), result)));
  }

  @ApiOperation({
    summary: 'Accept what the active manifest still asks of the server',
    description:
      'One consent act for the Server unit that grants the server-scope requested permissions the active ' +
      'manifest leaves outstanding, most often one whose risk rose since it was granted. A server review only ' +
      'grants: an optional permission is refused with a toggle, and a required one by switching the plugin off ' +
      'or uninstalling it. To consent to a staged update, approve it. Sending the same review again answers ' +
      'changed: false.',
  })
  @ApiResponse({ status: Http.Ok, type: ServerConsentActResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'You are not a server admin' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'The plugin was uninstalled' })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'PLUGIN_CONSENT_ACT_STALE: the plugin or a permission risk changed since the consent surface was read; ' +
      'read it again and answer again. PLUGIN_CONSENT_ACT_UNGRANTABLE: a permission answered Granted cannot be ' +
      'granted.',
  })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    description:
      'PLUGIN_CONSENT_ACT_ANSWER: an answer refuses a permission (rule server-refusal), or does not match what ' +
      'the server decides (rule and permissionSlugs say which). PLUGIN_CONSENT_ACT_LOCALE: locale is not one ' +
      'this server supports. Also a body that fails validation, such as an empty answers list.',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @HttpCode(Http.Ok)
  @Post(':slug/consent/review')
  reviewConsent(@Param('slug') slug: string, @Body() dto: ReviewConsentDto) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginUnitPluginNotFoundError).then(() =>
        this.serverConsentActs.review({
          slug,
          actorId: this.abilityService.getActingUserId(),
          manifestSha256: dto.manifestSha256,
          answers: dto.answers,
          locale: this.presentationLocale(dto.locale),
        }),
      ),
    ).pipe(map((result) => serverConsentActResponse(t('success.plugin.server_consent_reviewed', { slug }), result)));
  }

  @ApiOperation({ summary: 'Enable a plugin (server-level switch)' })
  @ApiOkResponse({ type: PluginRowResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @HttpCode(Http.Ok)
  @Post(':slug/enable')
  enable(@Param('slug') slug: string) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginLifecycleNotFoundError)
        .then(() => this.lifecycle.enable({ slug, actorId: this.abilityService.getActingUserId() }))
        .then((plugin) => this.withServerSecrets(plugin)),
    ).pipe(map((plugin) => ({ message: t('success.plugin.enabled', { slug }), plugin })));
  }

  @ApiOperation({ summary: 'Disable a plugin (server-level switch)' })
  @ApiOkResponse({ type: PluginRowResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @HttpCode(Http.Ok)
  @Post(':slug/disable')
  disable(@Param('slug') slug: string) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginLifecycleNotFoundError)
        .then(() => this.lifecycle.disable({ slug, actorId: this.abilityService.getActingUserId() }))
        .then((plugin) => this.withServerSecrets(plugin)),
    ).pipe(map((plugin) => ({ message: t('success.plugin.disabled', { slug }), plugin })));
  }

  @ApiOperation({
    summary: "Replace the server's plugin settings",
    description:
      "Writes the server's settings: the document (config), the plugin secrets (secrets), or both, in one " +
      'transaction; a body with neither is refused with 400. The document replaces the stored one and is ' +
      "validated against the manifest's config.server schema; each secret is validated against the names " +
      'config.server declares (#581). Every issue of both comes back in one 422. A write that changes anything ' +
      'triggers the settings hot-reload. The document the plugin already holds, in any key order, changes ' +
      'nothing (#903); a sent secret value always writes, and a clear of a secret that is not set changes ' +
      'nothing. A write that changes nothing is not written and triggers no reload. When the plugin is switched ' +
      'on but not loaded where its category runs, a write that changes the document or a secret also sets ' +
      'restartRequired, and the plugin loads at the next restart (#697). The response lists each declared server ' +
      'secret with whether it is set and since when (plugin.secrets), never a value. Last-writer-wins between two ' +
      'writes; a plugin manifest replaced mid-request is refused with 409.',
  })
  @ApiOkResponse({ type: PluginRowResponseDto })
  @ApiResponse({
    status: Http.BadRequest,
    description: 'A body that sends neither config nor secrets, or fails validation',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    type: PluginSettingsRefusalDto,
    description:
      'PLUGIN_CONFIG_VALIDATION: the settings document does not fit the server settings schema, or a sent ' +
      "secret is refused; issues[] names the violations of both together, a setting's by its JSON pointer, " +
      'one that is missing or not accepted included, ' +
      `and a secret's by the path secrets.<name> with the keyword ${SENT_SECRET_ISSUE_KEYWORDS_TEXT}. ` +
      'The keyword outbound-host marks a setting the plugin takes a host from whose value names none (#1293). ' +
      'PLUGIN_SETTINGS_UNDECLARED: the plugin has no server settings, so neither a document nor a secret can be ' +
      'written (#581).',
  })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'The active plugin manifest was replaced mid-request — an activation or a reinstall, not necessarily at a ' +
      'new version — so the document was judged against the old schema; reload and retry',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @Patch(':slug/settings')
  updateConfig(@Param('slug') slug: string, @Body() dto: UpdatePluginConfigDto) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginLifecycleNotFoundError).then(() =>
        this.lifecycle.updateConfig({
          slug,
          actorId: this.abilityService.getActingUserId(),
          config: dto.config,
          secrets: dto.secrets,
        }),
      ),
    ).pipe(
      map(({ plugin, secrets }) => ({
        message: t('success.plugin.config_updated', { slug }),
        // The server secrets' status sits beside the document it belongs
        // with, never a value (#581).
        plugin: { ...plugin, secrets },
      })),
    );
  }

  @ApiOperation({
    summary: "Read the server's plugin settings",
    description:
      "The server's settings as they stand, with what a settings form needs to draw itself: the server part's " +
      'JSON Schema (schema), the stored document (config), and each plugin secret the active plugin manifest ' +
      "declares for the server, with its label and description in the request's language, whether it is " +
      'required, and whether it is set and since when (secrets), never a value (#581). outboundHosts lists the ' +
      'hosts the plugin may reach with these settings (#1293). Gated as the settings ' +
      'write is, because the document is the settings a server admin writes.',
  })
  @ApiOkResponse({ type: PluginSettingsResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    description: 'PLUGIN_SETTINGS_UNDECLARED: the plugin has no server settings to read (#581).',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  // Must stay out of the response cache: read straight after the write that
  // changes it, which must be visible on the re-read.
  @Get(':slug/settings')
  readSettings(@Param('slug') slug: string) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginLifecycleNotFoundError).then(() =>
        this.lifecycle.readServerSettings(
          slug,
          this.abilityService.getActingUserId(),
          this.auditContext.getLocale() ?? undefined,
        ),
      ),
    );
  }

  @ApiOperation({
    summary: "Set or clear a plugin's execution mode",
    description:
      "A server admin's choice of the execution mode the plugin runs in: InProcess, SeparateProcess, or null to " +
      "clear the choice, so the server decides from the plugin's category (#197). SeparateProcess is refused " +
      "with 409 PLUGIN_EXECUTION_MODE_UNSUPPORTED for a category that can't run that way yet. The choice takes " +
      'effect when the process that runs the plugin restarts: when it changes the mode the plugin runs in, ' +
      'restartRequired is set for a plugin that is switched on, or switched off but still loaded, since switching ' +
      'it on again would serve the loaded copy in its old mode. The choice already stored writes nothing and ' +
      'records nothing. An update keeps the choice.',
  })
  @ApiOkResponse({ type: PluginRowResponseDto })
  @ApiResponse({ status: Http.BadRequest, description: 'A body without a mode, or with one that is not a mode' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({
    status: Http.Conflict,
    description: "PLUGIN_EXECUTION_MODE_UNSUPPORTED: plugins of this category can't run in their own process yet",
  })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @Patch(':slug/execution-mode')
  setExecutionMode(@Param('slug') slug: string, @Body() dto: SetPluginExecutionModeDto) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginLifecycleNotFoundError)
        .then(() =>
          this.lifecycle.setExecutionModeOverride({
            slug,
            actorId: this.abilityService.getActingUserId(),
            mode: dto.mode,
          }),
        )
        .then((plugin) => this.withServerSecrets(plugin)),
    ).pipe(map((plugin) => ({ message: t('success.plugin.execution_mode_updated', { slug }), plugin })));
  }

  @ApiOperation({
    summary: 'Set the release channels a plugin accepts beyond those that apply to it',
    description:
      "A plugin's extra release channels add to its registry source's own set, or to the server's when the " +
      'source has none or the plugin came from no registry (#1099). They count for this plugin in the ' +
      'registry it follows only: installing from an entry takes a release on one of them, and browsing marks ' +
      'it enabled. An empty list clears them. The set already stored writes nothing and records nothing. An ' +
      'update keeps them, an uninstall and a reinstall clear them.',
  })
  @ApiOkResponse({ type: PluginRowResponseDto })
  @ApiResponse({
    status: Http.BadRequest,
    description: 'A body without the list, or with one naming a channel twice or a channel that is not one',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @Patch(':slug/release-channels')
  setReleaseChannels(@Param('slug') slug: string, @Body() dto: SetPluginReleaseChannelsDto) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginLifecycleNotFoundError)
        .then(() =>
          this.updateSettings.setExtraReleaseChannels({
            slug,
            actorId: this.abilityService.getActingUserId(),
            channels: dto.extraReleaseChannels,
          }),
        )
        .then((plugin) => this.withServerSecrets(plugin)),
    ).pipe(map((plugin) => ({ message: t('success.plugin.release_channels_updated', { slug }), plugin })));
  }

  @ApiOperation({
    summary: 'Switch the scheduled update check on or off',
    description:
      "While on, the server asks the plugin's registry and the address its manifest names for newer releases, " +
      'about daily or as often as the manifest asks (#1099). It only reports what it finds: nothing is staged or ' +
      'installed. Off by default. A switch already as asked writes nothing and records nothing. An uninstall and ' +
      'a reinstall switch it off.',
  })
  @ApiOkResponse({ type: PluginRowResponseDto })
  @ApiResponse({ status: Http.BadRequest, description: 'A body without the switch, or with one that is not a boolean' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @Patch(':slug/update-check')
  setUpdateCheck(@Param('slug') slug: string, @Body() dto: SetPluginUpdateCheckDto) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginLifecycleNotFoundError)
        .then(() =>
          this.updateSettings.setUpdateCheckEnabled({
            slug,
            actorId: this.abilityService.getActingUserId(),
            enabled: dto.enabled,
          }),
        )
        .then((plugin) => this.withServerSecrets(plugin)),
    ).pipe(map((plugin) => ({ message: t('success.plugin.update_check_setting_updated', { slug }), plugin })));
  }

  @ApiOperation({
    summary: 'Check a plugin for a newer release now',
    description:
      "Asks the plugin's registry and the address its manifest names at once, whether or not the scheduled check " +
      'is on (#1099). The answer is what the check left, with a problem for each source it could not fully read. ' +
      'While problems remain, no available release does not mean the plugin is up to date.',
  })
  @ApiOkResponse({ type: PluginUpdateCheckResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @Post(':slug/update-check')
  @HttpCode(Http.Ok)
  checkForUpdate(@Param('slug') slug: string) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginLifecycleNotFoundError).then(() =>
        this.updateChecks.checkNow({ slug, actorId: this.abilityService.getActingUserId() }),
      ),
    ).pipe(map((result) => ({ message: checkNowMessage(slug, result), updateCheck: result.updateCheck })));
  }

  @ApiOperation({
    summary: 'Uninstall a plugin',
    description:
      'Purges all consent (grants and the declared-permission catalog — reinstall is fresh consent), retains the row; ' +
      "retains the server's settings and unit settings unless purgeData is true (which resets the server's settings " +
      "and deletes each household's and user's settings); and clears any staged update. Every uninstall deletes every " +
      'plugin secret, with or without purgeData: a reinstalled plugin that requires one needs it entered again, and ' +
      "the response's plugin.secrets lists each declared server secret as not set. Every household and user " +
      'unit is switched off, so each is switched on again after a reinstall. The loaded module keeps running ' +
      'until restart but is no longer served; restartRequired records that.',
  })
  @ApiOkResponse({ type: PluginUninstallResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was already uninstalled' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @HttpCode(Http.Ok)
  @Post(':slug/uninstall')
  uninstall(@Param('slug') slug: string, @Body() dto: UninstallPluginDto) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginLifecycleNotFoundError)
        .then(() =>
          this.lifecycle.uninstall({ slug, actorId: this.abilityService.getActingUserId(), purgeData: dto.purgeData }),
        )
        // The row carries the settings document, so it lists the server
        // secrets like every other row response. The uninstall has deleted
        // them, so each reads as not set (#581).
        .then(async ({ plugin, affectedUnits }) => ({
          affectedUnits,
          plugin: await this.withServerSecrets(plugin),
        })),
    ).pipe(
      map(({ plugin, affectedUnits }) => ({
        message: t('success.plugin.uninstalled', { slug }),
        plugin,
        affectedUnits,
      })),
    );
  }

  // ─── Update consent (#321): the C3 seam's first caller ────────────────────

  @ApiOperation({
    summary: 'Stage an update of a plugin from a posted plugin artifact, by its checksum',
    description:
      'Stages the plugin artifact the checksum names, posted earlier, as an update of this plugin, with the ' +
      'confirmations its read asked for (#1096). An update that needs nothing from the server admin is activated ' +
      'at once; otherwise it is a staged update that waits for an update approval. Either way the answer is 200, ' +
      'and `activated` says which. The plugin comes back as the inventory serves it, so a staged update shows ' +
      'with the stagingId an update approval or a rejection names. Sending it again once it is done, as a retry ' +
      'or a double click does, answers with what is recorded and changes nothing. A wrong or missing ' +
      'acknowledgement is a 409 challenge carrying what it expected. The advisory confirmations are checked ' +
      'first (#1095): a request missing those and others gets the advisory 409, then the next one on the next ' +
      'try. The artifact response lists everything up front.',
  })
  @ApiOkResponse({ type: StagePluginUpdateResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description: 'Insufficient permissions, or the update requests a permission no plugin may have',
  })
  @ApiResponse({
    status: Http.NotFound,
    description:
      "Plugin not installed, or outside the actor's ceiling; or no plugin artifact with this checksum is waiting",
  })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'A forbidden import was not acknowledged exactly; the plugin artifact carries the version the plugin runs; ' +
      'the plugin already has a staged update, which an update approval or a rejection must answer first; the ' +
      'plugin artifact is for another plugin; another plugin artifact became active while the update was being ' +
      'staged (PluginUpdateActiveArtifactMovedError — stage it again); the update would be activated at once ' +
      'and another DataGateway already has the name its DataGateway would take; or a server admin chose to run ' +
      "the plugin in its own process and the update's category can't run that way " +
      '(PLUGIN_UPDATE_EXECUTION_MODE_OVERRIDE_UNSUPPORTED — clear the choice first). ' +
      'PLUGIN_ADVISORY_CONFIRMATION: what was confirmed about the advisory check does not match what the server ' +
      'holds (`problem` says how, `expectedPackages` what it expects)',
  })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    type: PluginManifestRefusalDto,
    description:
      "The update's plugin manifest is not valid, requests a core permission that does not exist, or asks to " +
      "run in its own process where its category can't (EXECUTION_MODE_UNSUPPORTED among the `issues`)",
  })
  @ApiResponse({
    status: Http.ServiceUnavailable,
    description: 'Static analysis is unavailable on this server; an operator must fix the parser installation',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @HttpCode(Http.Ok)
  @Post(':slug/update/stage')
  stageUpdate(@Param('slug') slug: string, @Body() dto: StagePluginUpdateDto) {
    const locale = this.auditContext.getLocale() ?? undefined;

    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginUpdatePluginNotFoundError)
        .then(() =>
          this.stager.stage({
            slug,
            sha256: dto.sha256,
            actorId: this.abilityService.getActingUserId(),
            acknowledgeForbiddenImports: dto.acknowledgeForbiddenImports,
            acknowledgeAdvisoryPackages: dto.acknowledgeAdvisoryPackages,
            confirmAdvisorySkip: dto.confirmAdvisorySkip,
            deepScan: dto.deepScan,
          }),
        )
        // Read back through the inventory, as the install route reads a new
        // plugin, so a client gets one shape for it (#1096).
        .then(async (staging) => ({
          staging,
          plugin: await this.inventory.getBySlug(slug, locale),
          registryWarning: await this.registryWarningAfterCommit(
            slug,
            staging.activated ? staging.plugin.registrySlug : staging.plugin.pendingRegistrySlug,
          ),
        })),
    ).pipe(
      map(({ staging, plugin, registryWarning }) => ({
        message: this.stagingMessage(slug, staging),
        activated: staging.activated,
        plugin,
        dataGatewayNameConflict: staging.dataGatewayNameConflict,
        warnings: presentManifestWarnings(staging.warnings),
        registryWarning,
      })),
    );
  }

  @ApiOperation({
    summary: 'Approve the staged pending update',
    description:
      "The Server unit's consent to the staged update, recorded as one UpdateApprove consent act (act on the " +
      "response). It grants every server-scope permission the new manifest requires, at today's risk, a denied " +
      'one included: approving a version that requires a permission consents to it. It also grants each optional ' +
      'server-scope permission the Server unit has not decided, and leaves an optional decision that exists as it ' +
      'stands. It applies the declares[] catalog diff, and reports the household and user units owing a fresh decision for each scope on the ' +
      'response (reconsentHouseholdUnits, reconsentUserUnits). Those units keep whatever they were running: one ' +
      'owing a required permission reads review_pending until its owner decides, and one owing only a risk-raised ' +
      'optional permission has that feature off and reads review_pending too (#1149, #1661). Activation is DB-side — the running instance keeps the prior code until the ' +
      'next restart (restartRequired). Enforcement of the confirmation sets stays in the service; the 409 ' +
      'challenge bodies carry the prompt inputs to re-submit verbatim. The body names the staging it answers with ' +
      'the stagingId the staged-update read reported (#357).',
  })
  @ApiOkResponse({ type: ApprovePluginUpdateResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({
    status: Http.Gone,
    description:
      'Plugin was uninstalled — possibly while this update sat pending: an uninstall committing mid-decision ' +
      'rolls the approval back whole, so read this as "uninstalled while you were deciding", not "not found"',
  })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'No staged update; the staging named by stagingId was replaced since it was read ' +
      '(PluginUpdateStagingReplacedError — read it again); or a challenge: Critical confirmation required ' +
      '(expectedSlugs, every Critical permission the approval newly confers, a denied one included); or the ' +
      'update makes the plugin a data-gateway plugin and another DataGateway already has the name its DataGateway would take ' +
      '(dataGatewayName — rename that DataGateway, then approve again); or a server admin chose to run the plugin ' +
      "in its own process and the update's category can't run that way " +
      '(PLUGIN_UPDATE_EXECUTION_MODE_OVERRIDE_UNSUPPORTED — clear the choice, then approve again)',
  })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    type: PluginManifestRefusalDto,
    description:
      'Stored PENDING manifest failed re-validation, with `issues` (a corrupt ACTIVE manifest renders as 500 by ' +
      'design), or PLUGIN_CONSENT_ACT_LOCALE: locale is not one this server supports',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @HttpCode(Http.Ok)
  @Post(':slug/update/approve')
  approveUpdate(@Param('slug') slug: string, @Body() dto: ApprovePluginUpdateDto) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginUpdatePluginNotFoundError).then(() =>
        this.updates.approve({
          slug,
          approverId: this.abilityService.getActingUserId(),
          stagingId: dto.stagingId,
          shownRisks: dto.shownRisks,
          confirmCriticalSlugs: dto.confirmCriticalSlugs,
          // The locale the staged-update read was requested in, which the
          // approval's consent act records its presentation in (#1336, #1301).
          locale: this.presentationLocale(dto.locale),
        }),
      ),
    ).pipe(
      // The row carries the settings document, so it lists the server
      // secrets the manifest the approval made active declares (#581).
      mergeMap(async (result) => ({
        result,
        plugin: await this.withServerSecrets(result.plugin),
        registryWarning: await this.registryWarningAfterCommit(slug, result.plugin.registrySlug),
      })),
      map(({ result, plugin, registryWarning }) => ({
        // Activation always owes a restart, so the process role that loads
        // the plugin is the one to name (#1096).
        message: t('success.plugin.update_approved', {
          slug,
          version: result.plugin.version,
          processRole: roleLoading(result.plugin.category),
        }),
        plugin,
        comparison: result.comparison,
        act: actSummary(result.act),
        seededGrants: result.seededGrants,
        // Also on the row, surfaced top-level because it is the response's
        // one operational instruction: nothing serves the new code until a
        // restart.
        restartRequired: result.plugin.restartRequired,
        restartProcessRoles: restartProcessRoles(result.plugin),
        reconsentHouseholdUnits: result.reconsentHouseholdUnits,
        reconsentUserUnits: result.reconsentUserUnits,
        registryWarning,
      })),
    );
  }

  @ApiOperation({
    summary: 'Reject the staged pending update',
    description:
      'Clears the staged-update columns and emits plugin.update_rejected. Consent that households and users ' +
      'gave to this staged update ahead of time (pre-consent) is deleted with it, so a later update that ' +
      'requests the same permission asks again; the update_rejected lifecycle event lists each deleted ' +
      'pre-consent with its consent unit and the act that gave it. The staged plugin artifact stays on ' +
      'disk until the plugin artifact sweep (#1094), which runs at boot and every hour, removes it: no living ' +
      'plugin names it, and no running plugin was loaded from it; ' +
      'this endpoint never touches the filesystem. The body names the staging it answers with the stagingId the ' +
      'staged-update read, or the plugin read, reported (#357).',
  })
  @ApiOkResponse({ type: PluginRowResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'No staged update to reject, or the staging named by stagingId was replaced since it was read ' +
      '(PluginUpdateStagingReplacedError — read it again)',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @HttpCode(Http.Ok)
  @Post(':slug/update/reject')
  rejectUpdate(@Param('slug') slug: string, @Body() dto: RejectPluginUpdateDto) {
    return from(
      this.assertUnderCeiling(slug, Action.manage, PluginUpdatePluginNotFoundError)
        .then(() =>
          this.updates.reject({ slug, rejectorId: this.abilityService.getActingUserId(), stagingId: dto.stagingId }),
        )
        .then((plugin) => this.withServerSecrets(plugin)),
    ).pipe(map((plugin) => ({ message: t('success.plugin.update_rejected', { slug }), plugin })));
  }

  @ApiOperation({
    summary: 'Present the staged pending update for approval',
    description:
      "The approval screen's data source: the escalation comparison recomputed against today's decisions " +
      '(escalations, serverGating, deniedRequiredSlugs), pendingSince, stagingId (which approve and reject send back, ' +
      'so neither answers a staging the admin was not shown, #357), the declares[] catalog diff approving would ' +
      'apply (added/removed plugin-namespaced permissions — approving deletes the catalog rows of removed ones), ' +
      'noLongerRequested (the requested permissions the update stops requesting, whose consent decisions stop ' +
      'conferring), ' +
      "and the staged manifest's " +
      'consent surface localized for the requester. Approving deletes no consent decision: one on a removed or ' +
      'no longer requested permission is kept and confers nothing until a later update requests the permission ' +
      'at its consent scope. deniedRequiredSlugs lists the server-scope permissions the ' +
      'update requires that the Server unit denied: approving grants them. unitCoverage gives, for the household ' +
      'and the user scope, switchedOn (units with the plugin switched on) and covered (those of them approving ' +
      'would ask nothing of, such as a household that already accepted the staged update); the rest are told ' +
      'they owe re-consent when the update is approved. registryWarning warns when the plugin registry the staged ' +
      'version came from is switched off or removed on this server; the update can still be approved.',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @ApiResponse({ status: Http.Conflict, description: 'No pending update is staged' })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    type: PluginManifestRefusalDto,
    description:
      'Stored PENDING manifest failed re-validation, with `issues` (a corrupt ACTIVE manifest renders as 500 by design)',
  })
  @CheckPolicies(canReadServerPlugins)
  // The approval screen must stay out of the response cache — it exists to be
  // read right before approve/reject, and the comparison is recomputed
  // against TODAY's decisions. Serving it from the response cache would hand
  // the admin the very staleness the recompute exists to prevent.
  @Get(':slug/update/pending')
  pendingUpdate(@Param('slug') slug: string) {
    return from(this.loadPendingPresentation(slug));
  }

  // ─── Per-feature activation state (#354): for the Server unit ───────────

  @ApiOperation({
    summary: 'Per-feature activation state for the Server unit (#60)',
    description:
      'Why a feature is or is not running server-wide: per-feature active|disabled with a denied|pending reason ' +
      'paired with the blocking permission slugs. `perUnitSlugs` matters most from this viewpoint — the ' +
      'household/user-consented checks a server answer does NOT determine, so `active` here reads as "the gates ' +
      'this viewpoint owns are open", never as a fleet-wide green.',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @CheckPolicies(canReadServerPlugins)
  // Must stay out of the response cache: consent decisions must be visible on
  // the next read (#60).
  @Get(':slug/features')
  featureStates(@Param('slug') slug: string) {
    // The slug is resolved under the actor's ceiling first, as on every slug
    // route (#789). Past that there is no plugin-scope refusal to make here,
    // unlike a household: the household-viewpoint-on-server-scope rule
    // is `scope === Server && unit.scopeType === 'Household'`, so a Server
    // unit passes it at any plugin scope. For a slug under the ceiling, the
    // 404/410 pair and the guards that bracket the derivation come from the
    // slug entry point.
    return from(
      this.assertUnderCeiling(slug, Action.read, PluginFeatureStateNotFoundError).then(() =>
        this.featureState.resolveForUnitBySlug(slug, SERVER_PLUGIN_UNIT, this.auditContext.getLocale() ?? undefined),
      ),
    ).pipe(map((featureState) => ({ featureState })));
  }

  // ─── Plugin activity (#67): the server view ───────────────────────────────

  @ApiOperation({
    summary: "One plugin's activity, totalled per kind of consent unit",
    description:
      'What the plugin did over a range: its outbound calls by declared host, the events it emitted, its ' +
      'DataGateway driver calls, and what was refused, as bucketed counts with errors and summed durations. ' +
      'Each series totals one kind of consent unit (Server, Household, User) and never names a household or ' +
      `user. ${PLUGIN_ACTIVITY_RANGE_DESCRIPTION}`,
  })
  @ApiResponse({ status: Http.Ok, type: PluginActivityReadResponseDto })
  @ApiResponse(PLUGIN_ACTIVITY_RANGE_REFUSED_RESPONSE)
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "No plugin with this slug, or outside the actor's ceiling" })
  @CheckPolicies(canReadServerPlugins)
  // Must stay out of the response cache: counts flushed since the last read
  // must be visible on the next one (#67).
  @Get(':slug/activity')
  activity(@Param('slug') slug: string, @Query() query: PluginActivityQueryDto) {
    return from(
      this.assertUnderCeiling(slug, Action.read, PluginActivityNotFoundError).then(() =>
        this.activityReader.readBySlug(slug, { kind: 'server' }, pluginActivityQueryOf(query)),
      ),
    ).pipe(map((activity) => ({ activity })));
  }

  // ─── Single installed plugin (#354) ───────────────────────────────────────
  // Declared LAST deliberately. Every other route on this controller lives
  // under `:slug/<literal>`, so none can be shadowed by a one-segment
  // parametric path today — but a future single-segment LITERAL GET (say
  // `@Get('summary')`) declared after this one would be swallowed by `:slug`
  // and never reached. Keeping the catch-all at the bottom makes that
  // ordering structural instead of a comment somebody has to find.

  @ApiOperation({
    summary: 'One installed plugin, with its manifest detail',
    description:
      'The list entry plus what a page has no room for: the effective execution mode and the localized ' +
      'features[] the plugin declares. An uninstalled plugin is 410 here unconditionally — the ' +
      '`includeUninstalled` flag is a LIST filter and has no counterpart on this route, because a flag able to ' +
      'turn a 410 into a 200 would make one route report two statuses for identical state. Unlike the list, a ' +
      'stored manifest that cannot be read is a 500: the unreadable row is the entire response, and there is ' +
      'nothing left worth serving.',
  })
  @ApiResponse({ status: Http.Ok, type: PluginInventoryDetailResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: "Plugin not installed, or outside the actor's ceiling" })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @CheckPolicies(canReadServerPlugins)
  @Get(':slug')
  getBySlug(@Param('slug') slug: string) {
    return from(
      this.assertUnderCeiling(slug, Action.read, PluginInventoryNotFoundError).then(() =>
        this.inventory.getBySlug(slug, this.auditContext.getLocale() ?? undefined),
      ),
    ).pipe(map((plugin) => ({ plugin })));
  }

  /**
   * Resolves the route's slug under the actor's ceiling, before the route's
   * service runs (#789, #978).
   *
   * The gates here are type-level, so a key whose scope names one plugin
   * passes them on every slug, and the services read by slug alone. This
   * reads the slug under the actor's ceiling, with the slug as its scope, and
   * refuses a slug outside it with the route's own not-found error: the same
   * 404 and code as a slug never installed, so a key cannot tell which
   * plugins exist beyond its scope. It runs first, so a staged update or an
   * uninstalled plugin outside the scope answers 404, never the 409 or 410
   * its service would draw, and a write's seam is never reached.
   *
   * A read composes the ceiling the server list does, from the rules that
   * read the column its gate asks about. A write serves no column, so every
   * `manage` rule counts. Admin's rules carry no conditions, so the ceiling
   * admits every row, uninstalled plugins included, and the services draw
   * their own answers as before.
   */
  private async assertUnderCeiling(
    slug: string,
    action: typeof Action.read | typeof Action.manage,
    notFound: new (slug: string) => Error,
  ): Promise<void> {
    const underCeiling = await this.inventory.existsUnderCeiling(slug, (scope) =>
      this.scopeComposer.compose(
        ResourceType.Plugin,
        action,
        scope,
        action === Action.read ? SERVER_PLUGIN_COLUMN : undefined,
      ),
    );

    if (!underCeiling) {
      throw new notFound(slug);
    }
  }

  /**
   * The warning about the registry a version came from, as that registry stands
   * now, for the answer to a write that has committed (#1101). It is left out
   * when the registry can't be read, since the write stands: the catalog logs it.
   */
  private async registryWarningAfterCommit(
    slug: string,
    registrySlug: string | null,
  ): Promise<RegistryWarningDto | null | undefined> {
    return presentRegistryWarning(await this.catalog.outOfUseAfterCommit(slug, registrySlug));
  }

  /**
   * The staging's message, stating what the row the staging produced or found
   * shows rather than an event (#1096): a row can owe a restart for another
   * reason, and a repeated request can find no restart owed at all, so the
   * activated message says the version is active and names a process role
   * only when one is owed a restart.
   */
  private stagingMessage(slug: string, { plugin, activated }: PluginArtifactStagingResult) {
    if (!activated) {
      // Unreachable in practice: the stager answers a staged update only from
      // a row that holds one, and the staged columns are set as one set. A
      // row without its version is mapped rather than interpolated.
      if (plugin.pendingVersion === null) {
        throw new PluginUpdateNoPendingError(slug);
      }

      return t('success.plugin.update_staged', { slug, version: plugin.pendingVersion });
    }

    const [processRole] = restartProcessRoles(plugin);
    if (processRole === undefined) {
      return t('success.plugin.update_already_active', { slug, version: plugin.version });
    }

    return t('success.plugin.update_activated', { slug, version: plugin.version, processRole });
  }

  /**
   * The read's composition: `describePending` draws the 404/410/409
   * distinctions and recomputes the comparison; the presentation service
   * renders the staged manifest's check surface for the Server unit,
   * localized from CLS — from the SAME row describePending loaded, so the
   * comparison and the consent surface describe one staging by
   * construction, whatever resolves or re-stages concurrently.
   *
   * The row is the only shared snapshot, deliberately. A consent decision
   * landing between describePending's comparison and the presentation's own
   * grant read can still leave `deniedRequiredSlugs` disagreeing with a
   * check's decision state. That window is cosmetic and self-limiting:
   * approve works out what it grants, and the Critical confirmation it asks,
   * from the decisions read inside its own transaction, whatever this screen
   * rendered, so a stale screen cannot authorize anything — and closing it
   * would mean one transaction threaded through the presentation service, a
   * cross-service seam that is not worth a body re-derived on the next action.
   */
  private async loadPendingPresentation(slug: string): Promise<Record<string, unknown>> {
    await this.assertUnderCeiling(slug, Action.read, PluginUpdatePluginNotFoundError);

    const description = await this.updates.describePending(slug);
    // Presented FROM the row describePending loaded, never re-read: a
    // re-read opens a window in which the staged update resolves and is
    // replaced — possibly by the SAME version from the same artifact, which
    // only the staging id tells apart (#357) — and the body would mix two
    // updates. One snapshot makes
    // the comparison and the consent surface consistent by construction.
    const presentation = await this.presentation.presentPendingFromRow(
      description.plugin,
      SERVER_PLUGIN_UNIT,
      this.auditContext.getLocale() ?? undefined,
    );

    // Unreachable in practice — describePending threw for every state that
    // makes the presentation null — but the null contract is the
    // presentation service's, and mapping it beats a non-null assertion.
    if (presentation === null) {
      throw new PluginUpdateNoPendingError(slug);
    }

    return {
      activeVersion: description.plugin.version,
      pendingVersion: description.plugin.pendingVersion,
      pendingSince: description.pendingSince,
      // What approve and reject send back (#357): an answer naming a staging
      // that has since been replaced is refused instead of applied to it.
      stagingId: description.plugin.pendingStagingId,
      escalations: description.comparison.escalations,
      serverGating: description.comparison.serverGating,
      deniedRequiredSlugs: description.comparison.deniedRequiredSlugs,
      // Per scope, the units with the plugin switched on and those approving
      // would ask nothing of, by the same rule activation uses to decide who
      // owes re-consent (#1336): the rest are the units the approval reports
      // as owing.
      unitCoverage: description.unitCoverage,
      // The catalog diff approving would apply. Separate from `escalations`
      // because no escalation kind describes a declaration change, and a
      // declaration the plugin never requests appears in neither the checks
      // nor the escalations — approving deletes the catalog rows of `removed`,
      // and the screen has to be able to say so.
      declares: description.declares,
      // The requested permissions approving stops requesting (#577). Their
      // consent decisions are kept and stop conferring until a later update
      // requests them at their scope again (#1152). The staged consent
      // surface only omits them, and an omission is not a warning.
      noLongerRequested: description.noLongerRequested,
      // The DataGateway name the update would take, when another holds it:
      // the update approval is refused until it is free (#1096).
      dataGatewayNameConflict: description.dataGatewayNameConflict,
      // The registry may have been switched off or removed since the staging,
      // and approving is still allowed (#1101). Nothing has been written, so a
      // registry that can't be read fails this read rather than hide a warning.
      registryWarning: presentRegistryWarning(await this.catalog.outOfUse(description.plugin.pendingRegistrySlug)),
      // The plugin envelope ({id, slug, enabled}) rides inside — one wire
      // name for one fact.
      presentation,
    };
  }

  /**
   * The plugin's row as a server write that has committed left it, with each
   * server secret's status beside its settings document (#581). The status
   * is read after the write, so a failed read leaves `secrets` out rather
   * than failing a write that stands: the lifecycle service logs it.
   */
  private async withServerSecrets(
    plugin: Plugin,
  ): Promise<Plugin & { readonly secrets?: readonly PluginSecretStatus[] }> {
    const secrets = await this.lifecycle.serverSecretStatus(plugin);

    return secrets === null ? plugin : { ...plugin, secrets };
  }

  /**
   * The locale a server write that stores a presentation renders it in
   * (#1301): the one the body names, refused unless this server supports it,
   * else the request's own. Each route calls it after its ceiling check, so a
   * plugin outside the actor's ceiling still answers as not installed.
   */
  private presentationLocale(named: string | undefined): string | undefined {
    return consentActLocale(
      named,
      this.supportedLocales.getSupportedTags(),
      this.auditContext.getLocale() ?? undefined,
    );
  }
}
