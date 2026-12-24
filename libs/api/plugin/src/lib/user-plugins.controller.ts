import type { UserPluginUnit } from '@bge/actor-context';
import { AuditContextService, requireSessionUserId } from '@bge/actor-context';
import { Action, ResourceType } from '@bge/database';
import { SupportedLocalesService, t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard, ScopeComposer } from '@bge/permissions';
import type { ConsentActAnswer, ConsentActInput } from '@bge/plugin';
import {
  PluginActivityReader,
  PluginConsentActService,
  PluginConsentPresentationService,
  PluginFeatureStateService,
  PluginInventoryService,
  PluginUnitLifecycleService,
} from '@bge/plugin';
import { DefaultPaginationQueryDto, paginated, PaginatedResponseDto } from '@bge/shared';
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { consentActLocale } from './consent-act-locale';
import {
  consentActResponse,
  ConsentActResponseDto,
  ConsentSurfaceQueryDto,
  ConsentSurfaceResponseDto,
  PluginActivityQueryDto,
  pluginActivityQueryOf,
  PluginActivityReadResponseDto,
  PluginSettingsRefusalDto,
  PluginSettingsResponseDto,
  PluginUnitInventoryEntryDto,
  ReviewConsentDto,
  SENT_SECRET_ISSUE_KEYWORDS_TEXT,
  SwitchOnUserPluginDto,
  ToggleConsentDto,
  UpdatePluginConfigDto,
  UserUnitEnablementResponseDto,
} from './dto';
import { PluginExceptionFilter } from './filters/plugin-exception.filter';
import { PLUGIN_ACTIVITY_RANGE_DESCRIPTION, PLUGIN_ACTIVITY_RANGE_REFUSED_RESPONSE } from './plugin-activity.openapi';

const PaginatedUserPluginsResponse = PaginatedResponseDto(PluginUnitInventoryEntryDto, 'plugins');

/**
 * User-scope plugin consent (#59 Phase C4, #322): each user's own consent
 * acts (#1150) and the consent surface they answer. #323 adds the unit
 * enable/disable endpoints to this class, #67 the read of the plugin
 * activity counted for you, and #228 the write and read of
 * your own plugin settings. Self-addressed under `/users/me`
 * (#322): the acting user from CLS is BOTH the decider and the consent unit,
 * so no one else's unit is addressable. No permission seed exists for
 * deciding as a user (#59's C4 seeded only the server and household pairs).
 * The list is the one read with a seed: it composes the caller's ceiling on
 * `Plugin`, which every user holds through `read:plugin:installed`, so it
 * alone carries a policy gate.
 *
 * With no seed for the rest, PoliciesGuard has nothing to clamp an API key's
 * floor on — so the gate here is the actor KIND, on every route, the list's
 * too: user-scope consent is "decided by the user themself" (#225's predicate
 * taken literally), and an API key is an agent acting AS its owner, not the
 * owner. Without this, a key minted with
 * any unrelated scope could record consent to third-party code and create
 * the owner's enablement anchor — authority the key was never scoped to.
 */
@ApiBearerAuth()
@UseFilters(PluginExceptionFilter)
@ApiTags('user-plugins')
@Controller('users/me/plugins')
export class UserPluginsController {
  constructor(
    private readonly consentActs: PluginConsentActService,
    private readonly presentation: PluginConsentPresentationService,
    private readonly units: PluginUnitLifecycleService,
    private readonly featureState: PluginFeatureStateService,
    private readonly inventory: PluginInventoryService,
    private readonly auditContext: AuditContextService,
    private readonly scopeComposer: ScopeComposer,
    private readonly supportedLocales: SupportedLocalesService,
    private readonly activityReader: PluginActivityReader,
  ) {}

  // ─── Installed-plugin inventory for the acting user (#354) ────────────────

  @ApiOperation({
    summary: 'List the plugins you can enable, with your own enablement state',
    description:
      'Every installed plugin, with no narrowing for users: user-scope consent is legal at any plugin scope ' +
      '(#225), so unlike a household there is no plugin you cannot be anchored on. `unit.anchored` is ' +
      'false until you switch the plugin on, which creates your unit enablement — which is why an empty enablement ' +
      'history shows a populated list of not-yet-enabled plugins rather than nothing. `unit.state` is the stable ' +
      'unit state code and `unit.consent` the consent standing behind it. `unit.dormancy` is unavailable when the ' +
      "plugin's stored manifest cannot be read, a settings schema cannot be used, or the server settings do not " +
      'fit the active schema, and only a server admin can bring it back; it is needs_configuration when your own ' +
      'settings (PATCH …/settings) do not fit the user settings schema or a required secret of yours is not ' +
      'set, which you can fix yourself; otherwise null. Carries no ' +
      'version, provenance or install history, and never lists an uninstalled plugin: this surface exists to ' +
      'decide your own participation, not to inspect the server.',
  })
  @ApiResponse({ status: Http.Ok, type: PaginatedUserPluginsResponse })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description: 'API keys cannot read a user consent surface, and nor can an actor with no read on plugins',
  })
  // The read composes the caller's `Plugin` ceiling, so an actor with no rule
  // on `Plugin` is refused rather than served an empty page.
  @UseGuards(PoliciesGuard)
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Plugin))
  // Must stay out of the response cache: the grant, enable and disable writes
  // on this controller change these rows, and must be visible on the re-read.
  @Get()
  list(@Query() query: DefaultPaginationQueryDto) {
    return from(
      this.inventory.listForUser(
        this.selfUserId(),
        query,
        (scope) => this.scopeComposer.compose(ResourceType.Plugin, Action.read, scope),
        { locale: this.auditContext.getLocale() ?? undefined },
      ),
    ).pipe(map((page) => paginated('plugins', page, query, ResourceType.Plugin)));
  }

  @ApiOperation({
    summary: "Present your own consent surface: the active manifest's, or a staged update's",
    description:
      'Your consent surface: every requested permission, with your own decision state per permission — ' +
      "server-consented ones show the server's concrete state (one addressable decider), household-consented " +
      "ones read 'per-unit' (every household decides for itself) — plus riskLevel, required, grantable, localized " +
      'reason, and the localized features[] they group under. manifestSha256 names the plugin artifact presented, ' +
      'and stagedUpdate names an update waiting for the server admin. With manifest=staged it presents that ' +
      'update instead, so you can pre-consent; stagedOnly then marks what the active manifest does not request.',
  })
  @ApiResponse({ status: Http.Ok, type: ConsentSurfaceResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.NotFound, description: 'Plugin not installed, or (manifest=staged) no update waiting' })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  // Must stay out of the response cache: read right before a consent act,
  // whose writes must be visible on the re-read (#1150).
  @Get(':slug/consent')
  consentPresentation(@Param('slug') slug: string, @Query() query: ConsentSurfaceQueryDto = {}) {
    const unit: UserPluginUnit = { scopeType: 'User', userId: this.selfUserId() };
    const locale = this.auditContext.getLocale() ?? undefined;

    // The staged consent surface lets the user pre-consent (#1150).
    return from(
      query.manifest === 'staged'
        ? this.presentation.presentStagedForUnitBySlug(slug, unit, locale)
        : this.presentation.presentForUnitBySlug(slug, unit, locale),
    ).pipe(map((presentation) => ({ presentation })));
  }

  // ─── Consent acts (#1150) and your own switch (#323) ───────────────────────
  // Switching on, toggling and reviewing are each one recorded consent act.
  // Each answers 200 whether or not it changed anything (changed: false and
  // act: null when it did not), so repeating one is safe.

  @ApiOperation({
    summary: 'Switch the plugin on for yourself, answering its requested permissions',
    description:
      'One consent act: you answer the requested permissions you decide for yourself, as the active ' +
      "manifest's consent surface (GET …/consent) showed them, and the plugin is switched on for you. A " +
      'switch-on names the active manifest only; to pre-consent to a staged update, send a review ' +
      '(POST …/consent/review) against the manifest=staged consent surface. Every required permission must be Granted; optional ones may be answered either ' +
      'way or left for later. manifestSha256 names the consent surface the answers were read from. Optional ' +
      "config is validated against the manifest's config.user schema and written with the switch-on. Without " +
      'config, the settings you would hold (your retained document, or an empty one for a first switch-on) must ' +
      'fit that schema, whether or not the part is required. Optional secrets, your own plugin secrets, are ' +
      'validated against the names config.user declares and written with the switch-on; every required user ' +
      'secret must be set once it is written, counting the ones it sends and clears (#228). Switching on again ' +
      'without config or secrets, when nothing would change, answers changed: false; a unit already on whose ' +
      'retained settings no longer fit the plugin is answered 409 with the violations instead. unit.secrets ' +
      'lists each declared user secret with whether it is set and since when, never a value.',
  })
  @ApiResponse({ status: Http.Ok, type: ConsentActResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description: 'Only you can give consent for yourself: API keys and other non-user actors are refused',
  })
  @ApiResponse({ status: Http.NotFound, description: 'The plugin is not installed' })
  @ApiResponse({ status: Http.Gone, description: 'The plugin was uninstalled' })
  @ApiResponse({
    status: Http.Conflict,
    type: PluginSettingsRefusalDto,
    description:
      'PLUGIN_CONSENT_ACT_STALE: the plugin or a permission risk changed since the consent surface was read; ' +
      'read it again and answer again. PLUGIN_CONSENT_ACT_UNGRANTABLE: a required permission cannot be granted ' +
      'here, which only a server admin can fix. PLUGIN_SERVER_SETTINGS_REQUIRED: the server settings do not fit ' +
      "the active manifest's config.server schema, or a required server secret is not set, so the plugin runs " +
      'for no one until a server admin saves what it needs. PLUGIN_UNIT_CONFIG_REQUIRED: no config was sent, and ' +
      "the settings you would hold (your retained document, or an empty one) do not fit the manifest's " +
      'config.user schema; or a required user secret would not be set (issues[] names it by the path ' +
      'secrets.<name> with the keyword secret-required). issues[] names what to fix, and documentRequired is ' +
      'false. Also this code, with documentRequired true and an empty issues[]: a first switch-on sent no ' +
      'config while config.user is required. Secrets sent without a document do not stand in for it (#228).',
  })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    type: PluginSettingsRefusalDto,
    description:
      'PLUGIN_CONSENT_ACT_REQUIRED_SET: a required permission was left out (missingSlugs) or Denied ' +
      '(refusedSlugs). PLUGIN_CONSENT_ACT_ANSWER: an answer does not match what the plugin asks for (rule and ' +
      "permissionSlugs say which). PLUGIN_CONFIG_VALIDATION: config does not match the plugin's user settings " +
      "schema, or a sent secret is refused; issues[] names the violations of both together, a setting's by " +
      "its JSON pointer, one that is missing or not accepted included, and a secret's by the path secrets.<name> " +
      'with the keyword ' +
      `${SENT_SECRET_ISSUE_KEYWORDS_TEXT}. PLUGIN_SETTINGS_UNDECLARED: config or secrets were sent, but the ` +
      'plugin has no user settings. PLUGIN_CONSENT_ACT_LOCALE: locale is not one this server supports. Also a ' +
      'body that fails validation.',
  })
  @ApiResponse({
    status: Http.InternalServerError,
    description:
      "PLUGIN_CONFIG_SCHEMA_UNUSABLE: the active manifest's config.server or config.user schema cannot be used. " +
      'An unusable config.server schema means the plugin runs for no one; an unusable config.user schema means ' +
      'it runs for no user. Either way it stays that way until a version whose schemas can be used is ' +
      'installed, and a server admin must investigate (#697, #581, #228).',
  })
  @HttpCode(Http.Ok)
  @Post(':slug/enable')
  enable(@Param('slug') slug: string, @Body() dto: SwitchOnUserPluginDto) {
    return from(
      this.consentActs.switchOn({
        ...this.actInput(slug, dto, dto.answers),
        config: dto.config,
        secrets: dto.secrets,
      }),
    ).pipe(map((result) => consentActResponse(t('success.plugin.enabled', { slug }), result)));
  }

  @ApiOperation({
    summary: 'Grant or refuse one optional requested permission for yourself',
    description:
      'One consent act that changes your answer to one optional requested permission while the plugin is ' +
      'switched on for you. A required permission cannot be toggled: refusing one means switching the plugin ' +
      'off, or answering it in a review. Repeating your current answer answers changed: false.',
  })
  @ApiResponse({ status: Http.Ok, type: ConsentActResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description: 'Only you can give consent for yourself: API keys and other non-user actors are refused',
  })
  @ApiResponse({ status: Http.NotFound, description: 'The plugin is not installed' })
  @ApiResponse({ status: Http.Gone, description: 'The plugin was uninstalled' })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'PLUGIN_CONSENT_ACT_UNIT_OFF: the plugin is switched off for you; switch it on first. ' +
      'PLUGIN_CONSENT_ACT_STALE: the plugin or the permission risk changed since the consent surface was read. ' +
      'PLUGIN_CONSENT_ACT_UNGRANTABLE: the permission cannot be granted here.',
  })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    description:
      'PLUGIN_CONSENT_ACT_ANSWER: the permission is not requested, is required, or is not yours to decide ' +
      '(rule says which). PLUGIN_CONSENT_ACT_LOCALE: locale is not one this server supports. Also a body that ' +
      'fails validation.',
  })
  @HttpCode(Http.Ok)
  @Post(':slug/consent/toggle')
  toggleConsent(@Param('slug') slug: string, @Body() dto: ToggleConsentDto) {
    return from(this.consentActs.toggle(this.actInput(slug, dto, [dto.answer]))).pipe(
      map((result) => consentActResponse(t('success.plugin.consent_recorded', { slug }), result)),
    );
  }

  @ApiOperation({
    summary: 'Answer what the plugin, or its staged update, still asks you',
    description:
      'One consent act that answers the requested permissions the active manifest leaves outstanding for you, ' +
      'or, with the sha of a staged update, those the update adds (pre-consent). Refusing a required permission ' +
      'switches the plugin off for you in the same consent act, and the response says so (switchedOff: true). ' +
      'Sending that review again changes nothing and answers the same way.',
  })
  @ApiResponse({ status: Http.Ok, type: ConsentActResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description: 'Only you can give consent for yourself: API keys and other non-user actors are refused',
  })
  @ApiResponse({ status: Http.NotFound, description: 'The plugin is not installed' })
  @ApiResponse({ status: Http.Gone, description: 'The plugin was uninstalled' })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'PLUGIN_CONSENT_ACT_UNIT_OFF: the plugin is switched off for you. PLUGIN_CONSENT_ACT_STALE: the plugin, ' +
      'its staged update or a permission risk changed since the consent surface was read. ' +
      'PLUGIN_CONSENT_ACT_UNGRANTABLE: a permission answered Granted cannot be granted here.',
  })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    description:
      'PLUGIN_CONSENT_ACT_ANSWER: an answer does not match what is outstanding (rule and permissionSlugs say ' +
      'which). PLUGIN_CONSENT_ACT_LOCALE: locale is not one this server supports. Also a body that fails ' +
      'validation, such as an empty answers list.',
  })
  @HttpCode(Http.Ok)
  @Post(':slug/consent/review')
  reviewConsent(@Param('slug') slug: string, @Body() dto: ReviewConsentDto) {
    return from(this.consentActs.review(this.actInput(slug, dto, dto.answers))).pipe(
      map((result) =>
        consentActResponse(
          result.switchedOff
            ? t('success.plugin.consent_refused_switched_off', { slug })
            : t('success.plugin.consent_recorded', { slug }),
          result,
        ),
      ),
    );
  }

  @ApiOperation({
    summary: 'Switch this plugin off for yourself',
    description:
      'Flips your own switch off. Your consent decisions keep their records, and re-enabling restores exactly ' +
      'the state you left. The response lists each plugin secret the plugin declares for you with whether it is ' +
      'set and since when (unit.secrets), never a value (#581).',
  })
  @ApiOkResponse({ type: UserUnitEnablementResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Not a session user (API keys cannot act as a user here)' })
  @ApiResponse({ status: Http.NotFound, description: 'Plugin not installed, or no enablement anchor exists' })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @HttpCode(Http.Ok)
  @Post(':slug/disable')
  disable(@Param('slug') slug: string) {
    return from(this.units.disableUser({ slug, userId: this.selfUserId() })).pipe(
      map(({ unit, secrets }) => ({
        message: t('success.plugin.disabled', { slug }),
        // Read after the switch-off committed: a failed read leaves the list
        // out rather than failing a switch-off that stands (#581).
        unit: secrets === null ? unit : { ...unit, secrets },
      })),
    );
  }

  @ApiOperation({
    summary: 'Replace your own plugin settings',
    description:
      'Writes your own settings for the plugin: the document (config), your plugin secrets (secrets), or both, ' +
      'in one transaction; a body with neither is refused with 400. The document replaces the stored one and is ' +
      "validated against the manifest's config.user schema; each secret is validated against the names " +
      'config.user declares (#228). Every issue of both comes back in one 422. A write that changes nothing ' +
      '(the document you hold, or a clear of a secret that is not set) is not written and announces nothing; a ' +
      'sent secret value always writes. The response lists each declared user secret with whether it is set and ' +
      'since when (unit.secrets), never a value. Last-writer-wins; there is no optimistic locking. Validation ' +
      'against the ACTIVE schema is also what heals settings left stale by an update or reinstall.',
  })
  @ApiOkResponse({ type: UserUnitEnablementResponseDto })
  @ApiResponse({
    status: Http.BadRequest,
    description: 'A body that sends neither config nor secrets, or fails validation',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Not a session user (API keys cannot act as a user here)' })
  @ApiResponse({
    status: Http.NotFound,
    description: 'Plugin not installed, or never switched on for you (switch it on first)',
  })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    type: PluginSettingsRefusalDto,
    description:
      'PLUGIN_CONFIG_VALIDATION: the settings document does not fit the user settings schema, or a sent secret ' +
      "is refused; issues[] names the violations of both together, a setting's by its JSON pointer, " +
      'one that is missing or not accepted included, and a ' +
      `secret's by the path secrets.<name> with the keyword ${SENT_SECRET_ISSUE_KEYWORDS_TEXT}. ` +
      'PLUGIN_SETTINGS_UNDECLARED: the plugin has no user settings, so neither a document nor a secret can be ' +
      'written (#228).',
  })
  @ApiResponse({
    status: Http.Conflict,
    description:
      "The plugin's active manifest was replaced mid-request — an activation or a reinstall, not necessarily at a " +
      'new version — so the document was judged against the old schema',
  })
  @Patch(':slug/settings')
  updateConfig(@Param('slug') slug: string, @Body() dto: UpdatePluginConfigDto) {
    const userId = this.selfUserId();

    return from(
      this.units.updateUserConfig({ slug, userId, actorId: userId, config: dto.config, secrets: dto.secrets }),
    ).pipe(
      map(({ unit, secrets }) => ({
        message: t('success.plugin.config_updated', { slug }),
        // Your secrets' status sits beside the document it belongs with,
        // never a value (#228).
        unit: { ...unit, secrets },
      })),
    );
  }

  @ApiOperation({
    summary: 'Read your own plugin settings',
    description:
      'Your own settings for the plugin as they stand, with what a settings form needs to draw itself: the user ' +
      "part's JSON Schema (schema), whether a first switch-on must bring a document (required), your stored " +
      'document (config), and each plugin secret the active plugin manifest declares for users, with its label ' +
      "and description in the request's language, whether it is required, and whether it is set and since " +
      'when (secrets), never a value (#228). Before you switch the plugin on you read an empty document and ' +
      'every secret not set; with the plugin switched off you read what you kept.',
  })
  @ApiOkResponse({ type: PluginSettingsResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Not a session user (API keys cannot act as a user here)' })
  @ApiResponse({ status: Http.NotFound, description: 'Plugin not installed' })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    description: 'PLUGIN_SETTINGS_UNDECLARED: the plugin has no user settings to read (#228).',
  })
  // Must stay out of the response cache: read straight after the write that
  // changes it, which must be visible on the re-read.
  @Get(':slug/settings')
  readSettings(@Param('slug') slug: string) {
    const userId = this.selfUserId();

    return from(
      this.units.readUserSettings({
        slug,
        userId,
        actorId: userId,
        locale: this.auditContext.getLocale() ?? undefined,
      }),
    );
  }

  @ApiOperation({
    summary: 'Per-feature activation state for you (#60)',
    description:
      'Why a feature is or is not running for you: per-feature active|disabled with a denied|pending ' +
      'reason paired with the blocking permission slugs, plus the unit-level served, the unit state code, its ' +
      'dormancy and consent standing.',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Not a session user (API keys cannot act as a user here)' })
  @ApiResponse({ status: Http.NotFound, description: 'Plugin not installed' })
  @ApiResponse({ status: Http.Gone, description: 'Plugin was uninstalled' })
  // Must stay out of the response cache: consent decisions must be visible on
  // the next read (#60).
  @Get(':slug/features')
  featureStates(@Param('slug') slug: string) {
    const unit: UserPluginUnit = { scopeType: 'User', userId: this.selfUserId() };

    return from(this.featureState.resolveForUnitBySlug(slug, unit, this.auditContext.getLocale() ?? undefined)).pipe(
      map((featureState) => ({ featureState })),
    );
  }

  @ApiOperation({
    summary: "One plugin's activity for you",
    description:
      'What the plugin did for you over a range: its outbound calls by declared host, the events it emitted, ' +
      'its DataGateway driver calls, and what was refused, as bucketed counts with errors and summed durations. ' +
      "Only your own counts: never the Server unit's, a household's or another user's. Any plugin scope is " +
      `read, since you can switch on any plugin for yourself. ${PLUGIN_ACTIVITY_RANGE_DESCRIPTION}`,
  })
  @ApiResponse({ status: Http.Ok, type: PluginActivityReadResponseDto })
  @ApiResponse(PLUGIN_ACTIVITY_RANGE_REFUSED_RESPONSE)
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description: "Not a session user: API keys can't read a user's own plugin activity",
  })
  @ApiResponse({
    status: Http.NotFound,
    description: 'No plugin with this slug: never installed, or uninstalled with none of your activity left',
  })
  // Must stay out of the response cache: counts flushed since the last read
  // must be visible on the next one (#67).
  @Get(':slug/activity')
  activity(@Param('slug') slug: string, @Query() query: PluginActivityQueryDto) {
    const unit: UserPluginUnit = { scopeType: 'User', userId: this.selfUserId() };

    return from(this.activityReader.readBySlug(slug, { kind: 'unit', unit }, pluginActivityQueryOf(query))).pipe(
      map((activity) => ({ activity })),
    );
  }

  /**
   * "The user themself", enforced: only a session-user actor may exercise
   * these routes. An API key resolves to its OWNER's id everywhere else — here
   * that would let a key of any scope consent on the owner's behalf, so the
   * kind check IS the missing ability floor (see the class doc).
   */
  private selfUserId(): string {
    return requireSessionUserId(this.auditContext.getActor());
  }

  /**
   * What every consent act of your own hands the service (#1150): you are
   * both the unit and the actor, and the locale is the one the consent
   * surface was shown in: the one the body names, refused unless this server
   * supports it, else the request's own (#1301). The actor-kind check runs
   * here first, before the locale is judged or the service is asked.
   */
  private actInput(
    slug: string,
    body: { readonly locale?: string; readonly manifestSha256: string },
    answers: readonly ConsentActAnswer[],
  ): ConsentActInput {
    const userId = this.selfUserId();

    return {
      slug,
      unit: { scopeType: 'User', userId },
      actorId: userId,
      manifestSha256: body.manifestSha256,
      answers,
      locale: consentActLocale(
        body.locale,
        this.supportedLocales.getSupportedTags(),
        this.auditContext.getLocale() ?? undefined,
      ),
    };
  }
}
