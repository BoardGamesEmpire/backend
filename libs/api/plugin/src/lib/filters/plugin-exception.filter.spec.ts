import { Action, ResourceType, RiskLevel } from '@bge/database';
import { toErrorCode } from '@bge/i18n';
import type { PluginConfigIssue, StaticAnalysisFinding } from '@bge/plugin';
import * as pluginRuntime from '@bge/plugin';
import {
  PluginConfigValidationError,
  PluginConsentPresentationManifestError,
  PluginConsentPresentationNoStagedUpdateError,
  PluginConsentPresentationNotFoundError,
  PluginConsentPresentationTombstonedError,
  PluginDirectoryLayoutError,
  PluginDirectoryNotFoundError,
  PluginExecutionModeUnsupportedError,
  PluginFeatureStateManifestError,
  PluginFeatureStateNotFoundError,
  PluginFeatureStateTombstonedError,
  PluginInstallAuthorityError,
  PluginInstallConflictError,
  PluginInstallCriticalConfirmationError,
  PluginInstallDataGatewayNameConflictError,
  PluginInstallForbiddenPermissionError,
  PluginInstallManifestError,
  PluginInstallPermissionCollisionError,
  PluginInstallStaticAnalysisError,
  PluginInstallUnknownCorePermissionError,
  PluginInventoryManifestError,
  PluginLifecycleManifestError,
  PluginLifecyclePluginChangedError,
  PluginReinstallConflictError,
  PluginServerSettingsRequiredError,
  PluginSettingsUndeclaredError,
  PluginStaticAnalysisUnavailableError,
  PluginUnitAuthorityError,
  PluginUnitConfigRequiredError,
  PluginUnitHouseholdNotFoundError,
  PluginUnitManifestError,
  PluginUnitNotEnrolledError,
  PluginUnitPluginChangedError,
  PluginUnitPluginNotFoundError,
  PluginUnitPluginTombstonedError,
  PluginUnitScopeError,
  PluginUpdateActiveArtifactMovedError,
  PluginUpdateAuthorityError,
  PluginUpdateCriticalConfirmationError,
  PluginUpdateDataGatewayNameConflictError,
  PluginUpdateExecutionModeOverrideUnsupportedError,
  PluginUpdateForbiddenPermissionError,
  PluginUpdateManifestError,
  PluginUpdateNoPendingError,
  PluginUpdatePendingConflictError,
  PluginUpdatePluginNotFoundError,
  PluginUpdateStagingReplacedError,
  PluginUpdateStaticAnalysisError,
  PluginUpdateTombstonedError,
  PluginUpdateUnknownCorePermissionError,
  PluginUpdateVersionConflictError,
} from '@bge/plugin';
import * as pluginArtifacts from '@bge/plugin-artifacts';
import {
  PluginAdvisoryConfirmationError,
  PluginArchiveRefusedError,
  PluginArtifactBelongsToAnotherPluginError,
  PluginArtifactChecksumMismatchError,
  PluginArtifactDownloadFailedError,
  PluginArtifactLinkRefusedError,
  PluginArtifactNotFoundError,
  PluginArtifactTooLargeError,
  PluginRegistryEntryChecksumMismatchError,
  PluginRegistryEntryNotFoundError,
  PluginRegistryIdentityMismatchError,
  PluginRegistryIndexMalformedError,
  PluginRegistryReleaseMismatchError,
  PluginRegistryReleaseNotOfferedError,
  PluginRegistrySchemaUnsupportedError,
  PluginRegistrySourceAddressError,
  PluginRegistrySourceDisabledError,
  PluginRegistrySourceNotFoundError,
  PluginRegistrySourceOfficialError,
  PluginRegistrySourceSlugTakenError,
  PluginRegistryUnreachableError,
} from '@bge/plugin-artifacts';
import type { ManifestIssue } from '@boardgamesempire/plugin-manifest';
import { ManifestErrorCode } from '@boardgamesempire/plugin-manifest';
import type { ArgumentsHost, HttpException } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Http } from '@status/codes';
import { PluginArtifactSourceError } from '../plugin-artifact-source.error';
import { PluginArtifactUploadInvalidError } from '../upload/plugin-artifact-upload-invalid.error';
import { PLUGIN_EXCEPTION_FILTER_CATCHES, PluginExceptionFilter } from './plugin-exception.filter';

const AXIOS_FINDING: StaticAnalysisFinding = {
  file: 'dist/index.js',
  kind: 'esm-import',
  specifier: 'axios',
  severity: 'forbidden',
  scanScope: 'default',
};

const SCHEMA_ISSUE: ManifestIssue = {
  code: ManifestErrorCode.BGE_COMPAT_UNSATISFIED,
  path: 'bgeCompat',
  message: 'range not satisfied',
  params: { range: '>=2.0.0', bgeVersion: '1.0.0' },
};

const TOMBSTONED_AT = new Date('2026-08-01T00:00:00.000Z');

// A config-schema violation, NOT a manifest issue — the config gate carries
// ajv output (path/keyword/message), and the client's schema-driven form
// renders from it.
const CONFIG_ISSUE: PluginConfigIssue = {
  path: '/webhookUrl',
  keyword: 'required',
  message: "must have required property 'webhookUrl'",
  params: {},
};

/** The issues as a response carries them: only the message changes (#1173). */
const SCHEMA_ISSUE_ANSWERED = { ...SCHEMA_ISSUE, message: 't:errors.plugin_manifest.bge_compat_unsatisfied' };
const CONFIG_ISSUE_ANSWERED = { ...CONFIG_ISSUE, message: 't:errors.invalid_value.required' };

describe('PluginExceptionFilter', () => {
  let filter: PluginExceptionFilter;
  let superCatch: jest.SpyInstance;
  let translate: jest.Mock;
  let host: ArgumentsHost;
  let getCurrentAbilities: jest.Mock;

  /** An ability that reads Household or not; the filter asks nothing else of it. */
  const ability = (readsHousehold: boolean) => ({
    can: (action: Action, subject: ResourceType) =>
      readsHousehold && action === Action.read && subject === ResourceType.Household,
  });

  beforeEach(() => {
    // Echo the key back so tests can assert which catalog message was chosen —
    // never the raw domain-error message (English-only, admin-log copy).
    translate = jest.fn((key: string) => `t:${key}`);
    // A user session by default: every ability reads Household.
    getCurrentAbilities = jest.fn(() => [ability(true)]);
    filter = new PluginExceptionFilter(
      { translate } as never,
      { getLocale: () => 'en' } as never,
      { getCurrentAbilities, getActingUserId: () => 'user-1' } as never,
    );
    superCatch = jest.spyOn(BaseExceptionFilter.prototype, 'catch').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    host = { switchToHttp: () => ({ getResponse: () => ({}) }) } as unknown as ArgumentsHost;
  });

  afterEach(() => jest.restoreAllMocks());

  // The filter re-issues a structured HttpException after translating the
  // marker `message`, so we assert the resolved status/body handed to the base
  // filter.
  const rendered = (): HttpException => superCatch.mock.calls[0][0] as HttpException;
  const body = (): Record<string, unknown> => rendered().getResponse() as Record<string, unknown>;

  describe('the error envelope (#1260)', () => {
    it('derives the code from the error class name', () => {
      filter.catch(new PluginUnitScopeError('sample', 'server'), host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()).toEqual({
        statusCode: 422,
        error: 'Unprocessable Entity',
        message: 't:errors.plugin.unit_scope',
        code: 'PLUGIN_UNIT_SCOPE',
        slug: 'sample',
        scope: 'server',
      });
    });
  });

  describe('403 — authority and categorical exclusion', () => {
    it.each([
      [new PluginInstallAuthorityError('user-1'), 'install_authority'],
      [new PluginUpdateAuthorityError('user-1'), 'update_authority'],
    ] as const)('maps %s to 403 with localized copy', (exception, key) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.Forbidden);
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['code']).toBe(toErrorCode(exception.name));
      expect((rendered() as unknown as { cause?: unknown }).cause).toBe(exception);
    });

    it.each([
      [
        new PluginInstallForbiddenPermissionError('sample', 'manage:plugin', 'is a plugin-administration slug'),
        'install_forbidden_permission',
      ],
      [
        new PluginUpdateForbiddenPermissionError('sample', 'manage:plugin', 'is a plugin-administration slug'),
        'update_forbidden_permission',
      ],
    ] as const)('carries the offending permission slug on %s', (exception, key) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.Forbidden);
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['permissionSlug']).toBe('manage:plugin');
    });
  });

  describe('404 — unknown plugin', () => {
    it('maps PluginUpdatePluginNotFoundError to 404 with the slug', () => {
      filter.catch(new PluginUpdatePluginNotFoundError('sample'), host);

      expect(rendered().getStatus()).toBe(Http.NotFound);
      expect(body()['message']).toBe('t:errors.plugin.update_not_found');
      expect(body()['slug']).toBe('sample');
    });

    // Slug-addressed since D-BO: every not-found body carries `slug`.
    it.each([[new PluginConsentPresentationNotFoundError('sample'), 'presentation_not_found']] as const)(
      'maps %s to 404 with the slug',
      (exception, key) => {
        filter.catch(exception, host);

        expect(rendered().getStatus()).toBe(Http.NotFound);
        expect(body()['message']).toBe(`t:errors.plugin.${key}`);
        expect(body()['slug']).toBe('sample');
      },
    );

    it('maps a staged consent surface with nothing staged to 404 with its stable code (#1150)', () => {
      filter.catch(new PluginConsentPresentationNoStagedUpdateError('sample'), host);

      expect(rendered().getStatus()).toBe(Http.NotFound);
      expect(body()['code']).toBe('PLUGIN_CONSENT_PRESENTATION_NO_STAGED_UPDATE');
      expect(body()['message']).toBe('t:errors.plugin.consent_presentation_no_staged_update');
      expect(body()['slug']).toBe('sample');
    });
  });

  describe('410 — tombstoned (the record exists and says so, distinct from 404)', () => {
    const uninstalledAt = new Date('2026-08-01T00:00:00Z');

    // Wire naming is normalized: the plugin slug is `slug` in every body,
    // whatever the runtime error calls it — one client 410 handler for both.
    it.each([
      [new PluginUpdateTombstonedError('sample', uninstalledAt), 'update_tombstoned'],
      [new PluginConsentPresentationTombstonedError('sample', uninstalledAt), 'presentation_tombstoned'],
    ] as const)('maps %s to 410 with the tombstone timestamp', (exception, key) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.Gone);
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['slug']).toBe('sample');
      expect(body()['uninstalledAt']).toBe(uninstalledAt);
    });
  });

  describe('409 — state conflicts', () => {
    it.each([
      [new PluginInstallConflictError('sample'), 'install_conflict'],
      [new PluginUpdateVersionConflictError('sample', '2.0.0'), 'update_version_conflict'],
      [new PluginUpdatePendingConflictError('sample', '2.0.0', '2.1.0'), 'update_pending_conflict'],
      [new PluginUpdateNoPendingError('sample'), 'update_no_pending'],
      [new PluginUpdateStagingReplacedError('sample', 'staging-a'), 'update_staging_replaced'],
      [new PluginInstallPermissionCollisionError('sample', ['plugin|sample|sync']), 'install_permission_collision'],
    ] as const)('maps %s to 409', (exception, key) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['code']).toBe(toErrorCode(exception.name));
    });

    it('renders a lost reinstall race as 409 with its own copy and the slug, not the install-conflict copy (#1094)', () => {
      filter.catch(new PluginReinstallConflictError('sample'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['code']).toBe('PLUGIN_REINSTALL_CONFLICT');
      expect(body()['message']).toBe('t:errors.plugin.reinstall_conflict');
      expect(body()['slug']).toBe('sample');
    });

    it('renders a taken DataGateway name as 409 naming the plugin and the name, so the admin knows which row to rename (#1083)', () => {
      filter.catch(new PluginInstallDataGatewayNameConflictError('sample', 'Sample Gateway'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: 't:errors.plugin.data_gateway_name_conflict',
        code: 'PLUGIN_INSTALL_DATA_GATEWAY_NAME_CONFLICT',
        slug: 'sample',
        dataGatewayName: 'Sample Gateway',
      });
      expect(translate).toHaveBeenCalledWith(
        'errors.plugin.data_gateway_name_conflict',
        expect.objectContaining({ args: { slug: 'sample', name: 'Sample Gateway' } }),
      );
    });

    it('renders a DataGateway name an update needs and another row holds as 409, with copy for an update (#1083)', () => {
      filter.catch(new PluginUpdateDataGatewayNameConflictError('sample', 'Sample Gateway'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: 't:errors.plugin.update_data_gateway_name_conflict',
        code: 'PLUGIN_UPDATE_DATA_GATEWAY_NAME_CONFLICT',
        slug: 'sample',
        dataGatewayName: 'Sample Gateway',
      });
      expect(translate).toHaveBeenCalledWith(
        'errors.plugin.update_data_gateway_name_conflict',
        expect.objectContaining({ args: { slug: 'sample', name: 'Sample Gateway' } }),
      );
    });

    it('names the plugin and the staging the caller answered when that staging was replaced (#357)', () => {
      filter.catch(new PluginUpdateStagingReplacedError('sample', 'staging-a'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['code']).toBe('PLUGIN_UPDATE_STAGING_REPLACED');
      expect(body()['slug']).toBe('sample');
      expect(body()['stagingId']).toBe('staging-a');
    });

    it('renders a staging that another activation overtook as 409, naming both versions (#1096)', () => {
      filter.catch(new PluginUpdateActiveArtifactMovedError('sample', '2.0.0', '2.2.0'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: 't:errors.plugin.update_active_artifact_moved',
        code: 'PLUGIN_UPDATE_ACTIVE_ARTIFACT_MOVED',
        slug: 'sample',
        comparedVersion: '2.0.0',
        activeVersion: '2.2.0',
      });
      expect(translate).toHaveBeenCalledWith(
        'errors.plugin.update_active_artifact_moved',
        expect.objectContaining({ args: { slug: 'sample', activeVersion: '2.2.0' } }),
      );
    });

    it('PluginUpdateExecutionModeOverrideUnsupportedError maps to 409 and PLUGIN_UPDATE_EXECUTION_MODE_OVERRIDE_UNSUPPORTED (#197)', () => {
      filter.catch(new PluginUpdateExecutionModeOverrideUnsupportedError('sample', 'feedback-sink'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: 't:errors.plugin.update_execution_mode_override_unsupported',
        code: 'PLUGIN_UPDATE_EXECUTION_MODE_OVERRIDE_UNSUPPORTED',
        slug: 'sample',
        category: 'feedback-sink',
      });
      expect(translate).toHaveBeenCalledWith(
        'errors.plugin.update_execution_mode_override_unsupported',
        expect.objectContaining({ args: { category: 'feedback-sink' } }),
      );
    });

    it('PluginExecutionModeUnsupportedError maps to 409 and PLUGIN_EXECUTION_MODE_UNSUPPORTED, naming the category (#197)', () => {
      filter.catch(new PluginExecutionModeUnsupportedError('sample', 'feedback-sink'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: 't:errors.plugin.execution_mode_unsupported',
        code: 'PLUGIN_EXECUTION_MODE_UNSUPPORTED',
        slug: 'sample',
        category: 'feedback-sink',
      });
      expect(translate).toHaveBeenCalledWith(
        'errors.plugin.execution_mode_unsupported',
        expect.objectContaining({ args: { category: 'feedback-sink' } }),
      );
    });

    it('carries staged and incoming versions on a pending conflict', () => {
      filter.catch(new PluginUpdatePendingConflictError('sample', '2.0.0', '2.1.0'), host);

      expect(body()['pendingVersion']).toBe('2.0.0');
      expect(body()['incomingVersion']).toBe('2.1.0');
    });
  });

  describe('409 — confirmation challenges (prompt inputs come FROM the error)', () => {
    it.each([
      [
        new PluginInstallCriticalConfirmationError('sample', ['manage:safe_http_policy'], []),
        'install_critical_confirmation',
      ],
      [
        new PluginUpdateCriticalConfirmationError('sample', ['manage:safe_http_policy'], ['stale:slug']),
        'update_critical_confirmation',
      ],
    ] as const)('renders the Critical re-entry prompt on %s', (exception, key) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['expectedSlugs']).toEqual(['manage:safe_http_policy']);
      expect(body()['receivedSlugs']).toEqual(exception.receivedSlugs);
    });

    it.each([
      [new PluginInstallStaticAnalysisError('sample', [AXIOS_FINDING], ['axios'], []), 'install_static_analysis'],
      [
        new PluginUpdateStaticAnalysisError('sample', [AXIOS_FINDING], ['axios'], ['left-pad']),
        'update_static_analysis',
      ],
    ] as const)('renders the acknowledgement prompt on %s', (exception, key) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['findings']).toEqual([AXIOS_FINDING]);
      expect(body()['unacknowledgedSpecifiers']).toEqual(['axios']);
      expect(body()['unexpectedSpecifiers']).toEqual(exception.unexpectedSpecifiers);
    });
  });

  describe('422 — manifest and semantic validation', () => {
    it.each([
      [new PluginInstallManifestError('sample', 'schema failed', [SCHEMA_ISSUE]), 'install_manifest'],
      [new PluginUpdateManifestError('sample', 'new', 'schema failed', [SCHEMA_ISSUE]), 'update_manifest'],
    ] as const)('carries the collect-all issues on %s', (exception, key) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['issues']).toEqual([SCHEMA_ISSUE_ANSWERED]);
      expect(Logger.prototype.error).not.toHaveBeenCalled();
    });

    it('keeps a stored-PENDING manifest failure a 422 but logs it loud', () => {
      // Rejecting the staged update clears the state, so the request stays
      // caller-resolvable — but the failure may be drift, so operators hear it.
      filter.catch(
        new PluginUpdateManifestError('sample', 'pending', 'bgeCompat no longer satisfied', [SCHEMA_ISSUE]),
        host,
      );

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['message']).toBe('t:errors.plugin.update_manifest');
      expect(body()['source']).toBe('pending');
      expect(Logger.prototype.error).toHaveBeenCalled();
    });

    it('maps a stored-ACTIVE manifest failure to 500 like the other stored-manifest errors', () => {
      filter.catch(new PluginUpdateManifestError('sample', 'active', 'row/manifest drift', [SCHEMA_ISSUE]), host);

      expect(rendered().getStatus()).toBe(Http.InternalServerError);
      expect(body()['message']).toBe('t:errors.plugin.stored_manifest_invalid');
      expect(body()['source']).toBe('active');
      expect(body()['issues']).toEqual([SCHEMA_ISSUE_ANSWERED]);
      expect(Logger.prototype.error).toHaveBeenCalled();
    });

    it.each([
      [new PluginInstallUnknownCorePermissionError('sample', ['read:nope']), 'install_unknown_core_permissions'],
      [new PluginUpdateUnknownCorePermissionError('sample', ['read:nope']), 'update_unknown_core_permissions'],
    ] as const)('carries the collect-all missing slugs on %s', (exception, key) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['missingSlugs']).toEqual(['read:nope']);
    });
  });

  // The unit-enablement and feature-state families (#323) render statuses,
  // catalog keys, and body fields the clients build their levers from. The
  // vocabulary-completeness test below proves only that these classes reach
  // @Catch — it cannot catch a wrong status, a wrong key, or a dropped
  // field, so the renderings are asserted here (PR #363 review).
  describe('unit enablement and feature state (#323)', () => {
    it('maps the authority refusal to 403', () => {
      filter.catch(new PluginUnitAuthorityError('user-1'), host);

      expect(rendered().getStatus()).toBe(Http.Forbidden);
      expect(body()['message']).toBe('t:errors.plugin.unit_authority');
      expect(body()['code']).toBe('PLUGIN_UNIT_AUTHORITY');
    });

    it.each([
      [new PluginUnitPluginNotFoundError('sample'), 'unit_plugin_not_found'],
      [new PluginFeatureStateNotFoundError('sample'), 'feature_state_not_found'],
    ] as const)('maps %s to 404 with the slug', (exception, key) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.NotFound);
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['slug']).toBe('sample');
      expect(body()['code']).toBe(toErrorCode(exception.name));
    });

    it('maps a household deleted under a unit write or a consent act to 404 with the household copy the route guard gives (#548)', () => {
      const exception = new PluginUnitHouseholdNotFoundError('hh_1');

      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.NotFound);
      // The same marker the household liveness guard answers with, so a
      // request that loses the race to a delete reads like one that arrived
      // after it.
      expect(body()['message']).toBe('t:errors.household.not_found');
      expect(body()['householdId']).toBe('hh_1');
      expect(body()['code']).toBe(toErrorCode(exception.name));
    });

    // The liveness guard's rule (#553), applied where the status is chosen: an
    // actor it passes through untouched was never told which households exist,
    // so losing the race to a delete must not tell it either.
    const HIDDEN = [
      { actor: 'an API key with no household read', abilities: () => [ability(true), ability(false)] },
      { actor: 'an actor with no abilities', abilities: () => [] },
    ];
    const REFUSED = [
      {
        exception: new PluginUnitHouseholdNotFoundError('hh_1'),
        key: 'unit_authority',
        code: 'PLUGIN_UNIT_AUTHORITY',
      },
    ];

    it.each(HIDDEN.flatMap((hidden) => REFUSED.map((refused) => ({ ...hidden, ...refused }))))(
      "answers $actor the admin check's 403 for a $exception.name",
      ({ abilities, exception, key, code }) => {
        getCurrentAbilities.mockImplementation(abilities);

        filter.catch(exception, host);

        expect(rendered().getStatus()).toBe(Http.Forbidden);
        expect(body()['message']).toBe(`t:errors.plugin.${key}`);
        expect(body()['code']).toBe(code);
        expect(body()).not.toHaveProperty('householdId');
        // The logs still see what happened.
        expect((rendered() as unknown as { cause?: unknown }).cause).toBe(exception);
      },
    );

    it('asks for the abilities only when a household was deleted, so the other errors render without them', () => {
      getCurrentAbilities.mockImplementation(() => {
        throw new Error('not primed');
      });

      filter.catch(new PluginUnitPluginNotFoundError('sample'), host);

      expect(rendered().getStatus()).toBe(Http.NotFound);
      expect(getCurrentAbilities).not.toHaveBeenCalled();
    });

    it('maps the not-enrolled 404 with the addressed axis, so the client knows WHICH unit has no row', () => {
      filter.catch(new PluginUnitNotEnrolledError('sample', 'Household'), host);

      expect(rendered().getStatus()).toBe(Http.NotFound);
      expect(body()['message']).toBe('t:errors.plugin.unit_not_enrolled');
      expect(body()['slug']).toBe('sample');
      expect(body()['scopeType']).toBe('Household');
    });

    it.each([
      [new PluginUnitPluginTombstonedError('sample', TOMBSTONED_AT), 'unit_plugin_tombstoned'],
      [new PluginFeatureStateTombstonedError('sample', TOMBSTONED_AT), 'feature_state_tombstoned'],
    ] as const)('maps %s to 410 carrying uninstalledAt', (exception, key) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.Gone);
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['uninstalledAt']).toEqual(TOMBSTONED_AT);
    });

    it('maps the config gate to 409 carrying issues[] — the client renders its form from them', () => {
      filter.catch(new PluginUnitConfigRequiredError('sample', [CONFIG_ISSUE]), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['message']).toBe('t:errors.plugin.unit_config_required');
      expect(body()['slug']).toBe('sample');
      expect(body()['issues']).toEqual([CONFIG_ISSUE_ANSWERED]);
    });

    // A switch-on refused while the server's settings fail the active schema,
    // or a required plugin secret is not set (#697, #581): curable state, but
    // only a server admin can cure it, so the body names the plugin and nothing
    // the household or user could send.
    it("maps the server's settings refusal to 409 with its own code and copy (#697)", () => {
      filter.catch(new PluginServerSettingsRequiredError('sample'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['code']).toBe('PLUGIN_SERVER_SETTINGS_REQUIRED');
      expect(body()['message']).toBe('t:errors.plugin.server_settings_required');
      expect(body()['slug']).toBe('sample');
    });

    it('the config gate renders an EMPTY issues[] rather than omitting it when nothing was retained', () => {
      filter.catch(new PluginUnitConfigRequiredError('sample', []), host);

      expect(body()['issues']).toEqual([]);
      expect(body()['documentRequired']).toBe(false);
    });

    // A first switch-on that brings no document where the household part is
    // required: no secret can stand in for it, so the copy asks for the
    // document and documentRequired says so to a client (#581).
    it('renders a first switch-on missing its required document with its own copy (#581)', () => {
      filter.catch(new PluginUnitConfigRequiredError('sample', [], true), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['code']).toBe('PLUGIN_UNIT_CONFIG_REQUIRED');
      expect(body()['message']).toBe('t:errors.plugin.unit_config_document_required');
      expect(body()['documentRequired']).toBe(true);
      expect(body()['issues']).toEqual([]);
    });

    it('renders equal versions without implying a reinstall, for the A-B-A activation pair', () => {
      // #368: an activation away from and back to a version replaces the
      // manifest while leaving both discriminators where they were. The
      // version pair is equal here and the cause is still an activation, so
      // a client reading the pair to infer the cause would read it wrong —
      // `kind` is the field that answers whether consent survived.
      filter.catch(new PluginUnitPluginChangedError('sample', 'version-activated', '1.2.0', '1.2.0'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['kind']).toBe('version-activated');
      expect(body()['expectedVersion']).toBe('1.2.0');
      expect(body()['actualVersion']).toBe('1.2.0');
    });

    it('maps a mid-request activation to 409 naming both versions, so the retry is informed', () => {
      filter.catch(new PluginUnitPluginChangedError('sample', 'version-activated', '1.2.0', '1.3.0'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['message']).toBe('t:errors.plugin.unit_plugin_changed');
      expect(body()['kind']).toBe('version-activated');
      expect(body()['expectedVersion']).toBe('1.2.0');
      expect(body()['actualVersion']).toBe('1.3.0');
    });

    it('distinguishes a same-version reinstall by kind, since the version pair cannot', () => {
      filter.catch(new PluginUnitPluginChangedError('sample', 'reinstalled', '1.2.0', '1.2.0'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['kind']).toBe('reinstalled');
      expect(body()['expectedVersion']).toBe(body()['actualVersion']);
    });

    it('maps a config write against a moved plugin manifest to 409 naming the kind (#578)', () => {
      filter.catch(new PluginLifecyclePluginChangedError('sample', 'reinstalled', '1.2.0', '1.2.0'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['message']).toBe('t:errors.plugin.lifecycle_plugin_changed');
      expect(body()['slug']).toBe('sample');
      expect(body()['kind']).toBe('reinstalled');
      expect(body()['expectedVersion']).toBe('1.2.0');
      expect(body()['actualVersion']).toBe('1.2.0');
    });

    it('maps the scope refusal to 422 with the offending scope', () => {
      filter.catch(new PluginUnitScopeError('sample', 'server'), host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['message']).toBe('t:errors.plugin.unit_scope');
      expect(body()['slug']).toBe('sample');
    });

    // Settings written or read for a kind of consent unit the manifest has no
    // part for (#581): nothing the caller sends can make the write valid, and
    // a read has nothing to show, so it is the request that is wrong, and the
    // body names the part.
    it.each([
      ['household', 't:errors.plugin.settings_undeclared_household'],
      ['server', 't:errors.plugin.settings_undeclared_server'],
      ['user', 't:errors.plugin.settings_undeclared_user'],
    ] as const)('maps an undeclared %s settings part to 422 with its own code and message (#581)', (part, message) => {
      filter.catch(new PluginSettingsUndeclaredError('sample', part), host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['code']).toBe('PLUGIN_SETTINGS_UNDECLARED');
      expect(body()['message']).toBe(message);
      expect(body()['slug']).toBe('sample');
      expect(body()['part']).toBe(part);
    });

    it('maps a corrupt stored manifest on a unit write to 500, not to a caller error', () => {
      filter.catch(new PluginUnitManifestError('sample', 'schema drift', [SCHEMA_ISSUE]), host);

      expect(rendered().getStatus()).toBe(Http.InternalServerError);
      expect(body()['message']).toBe('t:errors.plugin.stored_manifest_invalid');
      expect(body()['issues']).toEqual([SCHEMA_ISSUE_ANSWERED]);
    });
  });

  describe('500 — corrupted server state, logged loud, generic copy', () => {
    it.each([
      [new PluginFeatureStateManifestError('sample', 'schema drift', [SCHEMA_ISSUE])],
      [new PluginConsentPresentationManifestError('sample', 'schema drift', [SCHEMA_ISSUE])],
    ])('maps stored-manifest corruption %s to 500 carrying the issues', (exception) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.InternalServerError);
      expect(body()['message']).toBe('t:errors.plugin.stored_manifest_invalid');
      expect(body()['slug']).toBe('sample');
      // Admin-diagnosable: the re-validation issues describe the plugin's own
      // stored manifest, not infrastructure state — they render (class doc).
      expect(body()['issues']).toEqual([SCHEMA_ISSUE_ANSWERED]);
      // ...and the operator log carries the structured fields, not just the
      // prose message — diagnosable without request replay.
      expect(Logger.prototype.error).toHaveBeenCalledWith(
        expect.stringContaining('BGE_COMPAT_UNSATISFIED'),
        expect.any(String),
      );
    });
  });

  // The inventory reads, the staged update's approval and the install ingress
  // all reach the directory resolver, so its two errors reach requests too.
  describe("500 — a plugin's files on the server do not match its record (#1094)", () => {
    const placed = `/var/lib/bge/plugins/sample/${'a'.repeat(64)}`;

    it.each([
      [new PluginDirectoryLayoutError('sample', 'manifest.json at directory root is missing'), 'directory_layout'],
      [new PluginDirectoryNotFoundError('sample', placed), 'directory_not_found'],
    ] as const)('renders %s as 500 with its own code and copy, and logs it loud (#1094)', (exception, key) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(Http.InternalServerError);
      expect(body()['code']).toBe(toErrorCode(exception.name));
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['slug']).toBe('sample');
      expect(Logger.prototype.error).toHaveBeenCalledWith(expect.stringContaining(exception.name), expect.any(String));
    });

    it('keeps the server path out of the body, for the log alone (#1094)', () => {
      filter.catch(new PluginDirectoryNotFoundError('sample', placed), host);

      expect(JSON.stringify(body())).not.toContain('/var/lib/bge');
      expect(Logger.prototype.error).toHaveBeenCalledWith(expect.stringContaining(placed), expect.any(String));
    });
  });

  describe("issues in the reader's language (#1173)", () => {
    const secretIssue: PluginConfigIssue = {
      path: 'secrets.apiKey',
      keyword: 'secret-required',
      message: "Secret 'apiKey' of plugin 'sample' is required and isn't set",
      params: { name: 'apiKey' },
    };

    beforeEach(() => {
      translate.mockImplementation((key: string, { lang }: { lang: string }) => `${lang}:${key}`);
      filter = new PluginExceptionFilter(
        { translate } as never,
        { getLocale: () => 'de' } as never,
        { getCurrentAbilities, getActingUserId: () => 'user-1' } as never,
      );
    });

    it.each([
      [new PluginInstallManifestError('sample', 'detail', [SCHEMA_ISSUE])],
      [new PluginUpdateManifestError('sample', 'new', 'detail', [SCHEMA_ISSUE])],
      [new PluginUpdateManifestError('sample', 'pending', 'detail', [SCHEMA_ISSUE])],
      [new PluginUpdateManifestError('sample', 'active', 'detail', [SCHEMA_ISSUE])],
      [new PluginFeatureStateManifestError('sample', 'detail', [SCHEMA_ISSUE])],
      [new PluginConsentPresentationManifestError('sample', 'detail', [SCHEMA_ISSUE])],
      [new PluginLifecycleManifestError('sample', 'detail', [SCHEMA_ISSUE])],
      [new PluginUnitManifestError('sample', 'detail', [SCHEMA_ISSUE])],
      [new PluginInventoryManifestError('sample', 'detail', [SCHEMA_ISSUE])],
    ])('translates the manifest issues of %s, and no other field of them', (exception) => {
      filter.catch(exception, host);

      expect(body()['issues']).toEqual([
        { ...SCHEMA_ISSUE, message: 'de:errors.plugin_manifest.bge_compat_unsatisfied' },
      ]);
    });

    it.each([
      [new PluginConfigValidationError('sample', [CONFIG_ISSUE, secretIssue])],
      [new PluginUnitConfigRequiredError('sample', [CONFIG_ISSUE, secretIssue])],
    ])('translates the settings and secret issues of %s, and no other field of them', (exception) => {
      filter.catch(exception, host);

      expect(body()['issues']).toEqual([
        { ...CONFIG_ISSUE, message: 'de:errors.invalid_value.required' },
        { ...secretIssue, message: 'de:errors.plugin_secret.required' },
      ]);
    });

    it.each([
      [new PluginUnitManifestError('sample', 'detail', [SCHEMA_ISSUE])],
      [new PluginUpdateManifestError('sample', 'active', 'detail', [SCHEMA_ISSUE])],
      [new PluginUpdateManifestError('sample', 'pending', 'detail', [SCHEMA_ISSUE])],
    ])("logs %s with each issue's English text, for the operator", (exception) => {
      filter.catch(exception, host);

      expect(Logger.prototype.error).toHaveBeenCalledWith(
        expect.stringContaining(SCHEMA_ISSUE.message),
        expect.any(String),
      );
      expect(Logger.prototype.error).not.toHaveBeenCalledWith(
        expect.stringContaining('__i18nMessage'),
        expect.anything(),
      );
    });
  });

  describe('delegation', () => {
    it('hands an unmapped error to the base filter untouched', () => {
      // Unreachable through @Catch (every caught class has a mapped ancestor),
      // but the error path must degrade, never crash — pin the fallback.
      const unmapped = new Error('not a plugin domain error');

      filter.catch(unmapped, host);

      expect(superCatch).toHaveBeenCalledWith(unmapped, host);
      expect(translate).not.toHaveBeenCalled();
    });
  });

  describe('subclass dispatch', () => {
    it('renders a subclass of a mapped error as its nearest mapped ancestor', () => {
      // The reachable miss case: a narrowed error declared OUTSIDE the
      // runtime's export surface — @Catch matches it by instanceof, and the
      // prototype walk must find the parent rendering instead of degrading
      // to the base filter's generic 500.
      class PluginUpdateManifestSchemaError extends PluginUpdateManifestError {}

      filter.catch(new PluginUpdateManifestSchemaError('sample', 'new', 'nested schema failure', [SCHEMA_ISSUE]), host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['message']).toBe('t:errors.plugin.update_manifest');
      expect(body()['issues']).toEqual([SCHEMA_ISSUE_ANSWERED]);
      // The runtime pins `name` as a literal instance field, so the subclass
      // inherits the ancestor's wire code — the dispatch contract stays stable.
      expect(body()['code']).toBe('PLUGIN_UPDATE_MANIFEST');
    });
  });

  describe('503 — static analysis unavailable (operator must act)', () => {
    it('maps PluginStaticAnalysisUnavailableError to 503 with the failed probes', () => {
      filter.catch(new PluginStaticAnalysisUnavailableError(['optional-chaining'], '1.9.15'), host);

      expect(rendered().getStatus()).toBe(Http.ServiceUnavailable);
      expect(body()['message']).toBe('t:errors.plugin.static_analysis_unavailable');
      expect(body()['failedCapabilities']).toEqual(['optional-chaining']);
      expect(body()['parserVersion']).toBe('1.9.15');
      expect(Logger.prototype.error).toHaveBeenCalled();
    });
  });

  describe('the install ingress: posting a plugin artifact and reading it back (#1094)', () => {
    it('renders a checksum mismatch as 422 with both checksums (#1094)', () => {
      filter.catch(new PluginArtifactChecksumMismatchError('a'.repeat(64), 'b'.repeat(64)), host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['code']).toBe('PLUGIN_ARTIFACT_CHECKSUM_MISMATCH');
      expect(body()['message']).toBe('t:errors.plugin.artifact_checksum_mismatch');
      expect(body()['expectedSha256']).toBe('a'.repeat(64));
      expect(body()['actualSha256']).toBe('b'.repeat(64));
    });

    // The copy for a given checksum tells the server admin to check the link
    // or file they chose, which is no help when the registry's own entry is
    // what disagrees with its link (#1097).
    it('renders a checksum a registry entry lists with its own copy (#1097)', () => {
      filter.catch(new PluginArtifactChecksumMismatchError('a'.repeat(64), 'b'.repeat(64), 'registry-entry'), host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['code']).toBe('PLUGIN_ARTIFACT_CHECKSUM_MISMATCH');
      expect(body()['message']).toBe('t:errors.plugin.artifact_checksum_mismatch_registry_entry');
      expect(body()['expectedSha256']).toBe('a'.repeat(64));
      expect(body()['actualSha256']).toBe('b'.repeat(64));
    });

    it('renders an expected value that is not a checksum with a null actual checksum (#1094)', () => {
      filter.catch(new PluginArtifactChecksumMismatchError('nope', null), host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['actualSha256']).toBeNull();
    });

    it('renders a plugin artifact over the limit as 413 with the limit (#1094)', () => {
      filter.catch(new PluginArtifactTooLargeError(104857600), host);

      expect(rendered().getStatus()).toBe(Http.PayloadTooLarge);
      expect(body()['code']).toBe('PLUGIN_ARTIFACT_TOO_LARGE');
      expect(body()['message']).toBe('t:errors.plugin.artifact_too_large');
      expect(body()['limitBytes']).toBe(104857600);
    });

    it.each([
      ['invalid-link', 'artifact_link_refused_invalid_link'],
      ['blocked-by-policy', 'artifact_link_refused_blocked_by_policy'],
      ['redirect-blocked', 'artifact_link_refused_redirect_blocked'],
      ['redirect-insecure', 'artifact_link_refused_redirect_insecure'],
      ['too-many-redirects', 'artifact_link_refused_too_many_redirects'],
    ] as const)('says why a %s link was refused, as 422 (#1094)', (reason, key) => {
      filter.catch(new PluginArtifactLinkRefusedError(reason), host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['code']).toBe('PLUGIN_ARTIFACT_LINK_REFUSED');
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['reason']).toBe(reason);
    });

    it.each([
      ['upstream-status', 404, 'artifact_download_failed_upstream_status'],
      ['unreachable', null, 'artifact_download_failed_unreachable'],
      ['timeout', null, 'artifact_download_failed_timeout'],
    ] as const)('says why a %s download failed, as 502 (#1094)', (reason, upstreamStatus, key) => {
      filter.catch(new PluginArtifactDownloadFailedError(reason, upstreamStatus), host);

      expect(rendered().getStatus()).toBe(Http.BadGateway);
      expect(body()['code']).toBe('PLUGIN_ARTIFACT_DOWNLOAD_FAILED');
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['reason']).toBe(reason);
      expect(body()['upstreamStatus']).toBe(upstreamStatus);
      expect(translate).toHaveBeenCalledWith(
        expect.stringContaining(`errors.plugin.${key}`),
        expect.objectContaining({ args: { upstreamStatus } }),
      );
    });

    // A server admin who picked a registry entry has no link to check or
    // correct, so its copy names the plugin registry instead (#1864).
    it.each([
      [
        new PluginArtifactLinkRefusedError('invalid-link', { source: 'registry-entry' }),
        'artifact_link_refused_invalid_link',
      ],
      [
        new PluginArtifactLinkRefusedError('blocked-by-policy', { source: 'registry-entry' }),
        'artifact_link_refused_blocked_by_policy',
      ],
      [
        new PluginArtifactLinkRefusedError('redirect-blocked', { source: 'registry-entry' }),
        'artifact_link_refused_redirect_blocked',
      ],
      [
        new PluginArtifactLinkRefusedError('redirect-insecure', { source: 'registry-entry' }),
        'artifact_link_refused_redirect_insecure',
      ],
      [
        new PluginArtifactLinkRefusedError('too-many-redirects', { source: 'registry-entry' }),
        'artifact_link_refused_too_many_redirects',
      ],
      [
        new PluginArtifactDownloadFailedError('upstream-status', 404, { source: 'registry-entry' }),
        'artifact_download_failed_upstream_status',
      ],
      [
        new PluginArtifactDownloadFailedError('unreachable', null, { source: 'registry-entry' }),
        'artifact_download_failed_unreachable',
      ],
      [
        new PluginArtifactDownloadFailedError('timeout', null, { source: 'registry-entry' }),
        'artifact_download_failed_timeout',
      ],
    ])("says it is the plugin registry's link in %s, and sends no source (#1864)", (exception, key) => {
      filter.catch(exception, host);

      expect(body()['message']).toBe(`t:errors.plugin.${key}_registry_entry`);
      expect(body()['reason']).toBe(exception.reason);
      expect(body()).not.toHaveProperty('source');
    });

    it('cuts an archive entry name to 200 characters in the body (#1094)', () => {
      filter.catch(new PluginArchiveRefusedError('unsafe-path', '../'.repeat(300)), host);

      expect((body()['entry'] as string).length).toBe(200);
    });

    it('cuts an archive entry name before a character that crosses the cut (#1173)', () => {
      filter.catch(new PluginArchiveRefusedError('unsafe-path', `${'x'.repeat(199)}😀`), host);

      expect(body()['entry']).toBe('x'.repeat(199));
    });

    it('renders an unknown plugin artifact as 404 with the checksum asked for (#1094)', () => {
      filter.catch(new PluginArtifactNotFoundError('c'.repeat(64)), host);

      expect(rendered().getStatus()).toBe(Http.NotFound);
      expect(body()['code']).toBe('PLUGIN_ARTIFACT_NOT_FOUND');
      expect(body()['message']).toBe('t:errors.plugin.artifact_not_found');
      expect(body()['sha256']).toBe('c'.repeat(64));
    });

    it.each(['packages', 'skip-required', 'skip-not-needed'] as const)(
      'renders an advisory confirmation refused for %s as 409 with what is expected (#1095)',
      (problem) => {
        filter.catch(new PluginAdvisoryConfirmationError('acme.demo-sink', problem, ['left-pad'], ['minimist']), host);

        expect(rendered().getStatus()).toBe(Http.Conflict);
        expect(body()).toMatchObject({
          code: 'PLUGIN_ADVISORY_CONFIRMATION',
          message: `t:errors.plugin.advisory_confirmation_${problem.replaceAll('-', '_')}`,
          slug: 'acme.demo-sink',
          problem,
          expectedPackages: ['left-pad'],
          receivedPackages: ['minimist'],
        });
      },
    );

    it("renders another plugin's artifact named for an update as 409, naming both plugins (#1096)", () => {
      filter.catch(new PluginArtifactBelongsToAnotherPluginError('acme.demo-sink', 'other-sink', 'c'.repeat(64)), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['code']).toBe('PLUGIN_ARTIFACT_BELONGS_TO_ANOTHER_PLUGIN');
      expect(body()['message']).toBe('t:errors.plugin.artifact_belongs_to_another_plugin');
      expect(body()['slug']).toBe('acme.demo-sink');
      expect(body()['artifactSlug']).toBe('other-sink');
      expect(body()['sha256']).toBe('c'.repeat(64));
      expect(translate).toHaveBeenCalledWith(
        expect.stringContaining('errors.plugin.artifact_belongs_to_another_plugin'),
        expect.objectContaining({ args: { slug: 'acme.demo-sink', artifactSlug: 'other-sink' } }),
      );
    });

    it.each([
      ['none', 'artifact_source'],
      ['both', 'artifact_source'],
    ] as const)('renders a request with %s of link and file as 400 (#1094)', (reason, key) => {
      filter.catch(new PluginArtifactSourceError(reason), host);

      expect(rendered().getStatus()).toBe(Http.BadRequest);
      expect(body()['code']).toBe('PLUGIN_ARTIFACT_SOURCE');
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['reason']).toBe(reason);
    });

    it("renders an upload in a form the route does not take as 400 with localized copy, never multer's (#1094)", () => {
      filter.catch(new PluginArtifactUploadInvalidError({ cause: new Error('Unexpected field - other') }), host);

      expect(rendered().getStatus()).toBe(Http.BadRequest);
      expect(body()['code']).toBe('PLUGIN_ARTIFACT_UPLOAD_INVALID');
      expect(body()['message']).toBe('t:errors.plugin.artifact_upload_invalid');
      expect(JSON.stringify(body())).not.toContain('Unexpected field');
    });

    it('says which archive rule refused it (#1094)', () => {
      filter.catch(new PluginArchiveRefusedError('unsafe-path', '../x'), host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['code']).toBe('PLUGIN_ARCHIVE_REFUSED');
      expect(body()['message']).toBe('t:errors.plugin.artifact_archive_unsafe_path');
      expect(body()['fields']).toBeUndefined();
      expect(body()['rule']).toBe('unsafe-path');
      expect(body()['entry']).toBe('../x');
    });

    it.each([
      ['not-gzip', 'artifact_archive_not_gzip'],
      ['corrupt', 'artifact_archive_corrupt'],
      ['entry-type', 'artifact_archive_entry_type'],
      ['unsafe-path', 'artifact_archive_unsafe_path'],
      ['top-level', 'artifact_archive_top_level'],
      ['entry-count', 'artifact_archive_entry_count'],
      ['extracted-size', 'artifact_archive_extracted_size'],
      ['required-file', 'artifact_archive_required_file'],
      ['manifest-slug', 'artifact_archive_manifest_slug'],
      ['manifest-size', 'artifact_archive_manifest_size'],
    ] as const)('has its own copy for the %s archive rule (#1094)', (rule, key) => {
      filter.catch(new PluginArchiveRefusedError(rule), host);

      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['rule']).toBe(rule);
    });
  });

  describe('plugin registries (#1097)', () => {
    it('renders a registry this server does not have as 404 with its slug', () => {
      filter.catch(new PluginRegistrySourceNotFoundError('nope'), host);

      expect(rendered().getStatus()).toBe(Http.NotFound);
      expect(body()['code']).toBe('PLUGIN_REGISTRY_SOURCE_NOT_FOUND');
      expect(body()['message']).toBe('t:errors.plugin.registry_source_not_found');
      expect(body()['registrySlug']).toBe('nope');
    });

    it('renders an install from a registry that is switched off as 409 (#1101)', () => {
      filter.catch(new PluginRegistrySourceDisabledError('acme'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['code']).toBe('PLUGIN_REGISTRY_SOURCE_DISABLED');
      expect(body()['message']).toBe('t:errors.plugin.registry_source_disabled');
      expect(body()['registrySlug']).toBe('acme');
    });

    it.each([
      [
        'a slug a source already has',
        new PluginRegistrySourceSlugTakenError('acme'),
        Http.Conflict,
        'PLUGIN_REGISTRY_SOURCE_SLUG_TAKEN',
        'registry_source_slug_taken',
        { registrySlug: 'acme' },
      ],
      [
        'an address with a username or password',
        new PluginRegistrySourceAddressError('credentials'),
        Http.UnprocessableEntity,
        'PLUGIN_REGISTRY_SOURCE_ADDRESS',
        'registry_source_address',
        { reason: 'credentials' },
      ],
      [
        'removing the official registry',
        new PluginRegistrySourceOfficialError('bge-official'),
        Http.Conflict,
        'PLUGIN_REGISTRY_SOURCE_OFFICIAL',
        'registry_source_official',
        { registrySlug: 'bge-official' },
      ],
    ])('refuses %s (#1101)', (_, error, status, code, key, fields) => {
      filter.catch(error, host);

      expect(rendered().getStatus()).toBe(status);
      expect(body()['code']).toBe(code);
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()).toMatchObject(fields);
    });

    // An address being added has no source yet, so no slug to name (#1101).
    it.each([
      ['unreachable', new PluginRegistryUnreachableError(null, 'timeout', null)],
      ['not an index', new PluginRegistryIndexMalformedError(null, ['index is not an object'])],
      ['a newer format', new PluginRegistrySchemaUnsupportedError(null, 2)],
    ])('renders an address being added that is %s with a null registry slug (#1101)', (_, error) => {
      filter.catch(error, host);

      expect(rendered().getStatus()).toBe(Http.BadGateway);
      expect(body()).toHaveProperty('registrySlug', null);
    });

    // Each reason has its own copy, and each copy ends by saying that
    // installing by link or upload still works.
    it.each([
      ['unreachable', null, 'registry_unreachable_unreachable'],
      ['timeout', null, 'registry_unreachable_timeout'],
      ['upstream-status', 503, 'registry_unreachable_upstream_status'],
      ['blocked-by-policy', null, 'registry_unreachable_blocked_by_policy'],
      ['invalid-link', null, 'registry_unreachable_invalid_link'],
      ['redirect-blocked', null, 'registry_unreachable_redirect_blocked'],
      ['redirect-insecure', null, 'registry_unreachable_redirect_insecure'],
      ['too-many-redirects', null, 'registry_unreachable_too_many_redirects'],
      ['too-large', null, 'registry_unreachable_too_large'],
    ] as const)('says why a registry that is %s could not be read, as 502', (reason, upstreamStatus, key) => {
      filter.catch(new PluginRegistryUnreachableError('bge-official', reason, upstreamStatus), host);

      expect(rendered().getStatus()).toBe(Http.BadGateway);
      expect(body()['code']).toBe('PLUGIN_REGISTRY_UNREACHABLE');
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['registrySlug']).toBe('bge-official');
      expect(body()['reason']).toBe(reason);
      expect(body()['upstreamStatus']).toBe(upstreamStatus);
      expect(translate).toHaveBeenCalledWith(
        expect.stringContaining(`errors.plugin.${key}`),
        expect.objectContaining({ args: { upstreamStatus } }),
      );
    });

    it('renders an index that is not an index as 502, keeping the issues out of the body', () => {
      filter.catch(new PluginRegistryIndexMalformedError('bge-official', ['index is not an object']), host);

      expect(rendered().getStatus()).toBe(Http.BadGateway);
      expect(body()['code']).toBe('PLUGIN_REGISTRY_INDEX_MALFORMED');
      expect(body()['message']).toBe('t:errors.plugin.registry_index_malformed');
      expect(body()['registrySlug']).toBe('bge-official');
      expect(JSON.stringify(body())).not.toContain('index is not an object');
    });

    it('renders an index that names another registry as 502 with both slugs (#1097)', () => {
      filter.catch(new PluginRegistryIdentityMismatchError('bge-official', 'someone-else'), host);

      expect(rendered().getStatus()).toBe(Http.BadGateway);
      expect(body()['code']).toBe('PLUGIN_REGISTRY_IDENTITY_MISMATCH');
      expect(body()['message']).toBe('t:errors.plugin.registry_identity_mismatch');
      expect(body()['registrySlug']).toBe('bge-official');
      expect(body()['indexSlug']).toBe('someone-else');
    });

    it('renders a schema version this server does not read as 502 with the version', () => {
      filter.catch(new PluginRegistrySchemaUnsupportedError('bge-official', 2), host);

      expect(rendered().getStatus()).toBe(Http.BadGateway);
      expect(body()['code']).toBe('PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED');
      expect(body()['message']).toBe('t:errors.plugin.registry_schema_unsupported');
      expect(body()['registrySlug']).toBe('bge-official');
      expect(body()['registrySchemaVersion']).toBe(2);
    });

    it('renders an entry the index no longer lists as 404', () => {
      filter.catch(new PluginRegistryEntryNotFoundError('bge-official', 'digest'), host);

      expect(rendered().getStatus()).toBe(Http.NotFound);
      expect(body()['code']).toBe('PLUGIN_REGISTRY_ENTRY_NOT_FOUND');
      expect(body()['message']).toBe('t:errors.plugin.registry_entry_not_found');
      expect(body()['registrySlug']).toBe('bge-official');
      expect(body()['slug']).toBe('digest');
    });

    it('renders a version not on an enabled release channel as 409, naming the version that is offered', () => {
      filter.catch(new PluginRegistryReleaseNotOfferedError('bge-official', 'digest', '1.3.0-beta.2', '1.2.0'), host);

      expect(rendered().getStatus()).toBe(Http.Conflict);
      expect(body()['code']).toBe('PLUGIN_REGISTRY_RELEASE_NOT_OFFERED');
      expect(body()['message']).toBe('t:errors.plugin.registry_release_not_offered');
      expect(body()).toMatchObject({
        registrySlug: 'bge-official',
        slug: 'digest',
        version: '1.3.0-beta.2',
        offeredVersion: '1.2.0',
      });
    });

    // Raised before anything is downloaded, so its copy points at the sent
    // checksum, not at the registry's file (#1097).
    it("renders a sent checksum that is not the entry's as 422, with both checksums (#1097)", () => {
      filter.catch(
        new PluginRegistryEntryChecksumMismatchError(
          'bge-official',
          'acme.demo-sink',
          '1.2.0',
          'a'.repeat(64),
          'b'.repeat(64),
        ),
        host,
      );

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['code']).toBe('PLUGIN_REGISTRY_ENTRY_CHECKSUM_MISMATCH');
      expect(body()['message']).toBe('t:errors.plugin.registry_entry_checksum_mismatch');
      expect(body()).toMatchObject({
        registrySlug: 'bge-official',
        slug: 'acme.demo-sink',
        version: '1.2.0',
        sentSha256: 'a'.repeat(64),
        listedSha256: 'b'.repeat(64),
      });
      expect(body()).not.toHaveProperty('actualSha256');
    });

    it('renders an artifact that is not what its entry lists as 422, with both values', () => {
      filter.catch(new PluginRegistryReleaseMismatchError('bge-official', 'version', '1.2.0', '1.2.1'), host);

      expect(rendered().getStatus()).toBe(Http.UnprocessableEntity);
      expect(body()['code']).toBe('PLUGIN_REGISTRY_RELEASE_MISMATCH');
      expect(body()['message']).toBe('t:errors.plugin.registry_release_mismatch');
      expect(body()).toMatchObject({
        registrySlug: 'bge-official',
        field: 'version',
        listed: '1.2.0',
        actual: '1.2.1',
      });
    });
  });

  // The five refusals of a consent act (#1150): each carries its stable code
  // and the fields a client needs to say what to do next.
  describe('consent act refusals (#1150)', () => {
    it.each([
      {
        exception: new pluginRuntime.PluginConsentActStaleError('sample', 'risk', [
          { permissionSlug: 'plugin|sample|sync', shownRiskLevel: RiskLevel.Low, currentRiskLevel: RiskLevel.High },
        ]),
        status: Http.Conflict,
        code: 'PLUGIN_CONSENT_ACT_STALE',
        key: 'consent_act_stale',
        fields: {
          slug: 'sample',
          kind: 'risk',
          staleRisks: [
            { permissionSlug: 'plugin|sample|sync', shownRiskLevel: RiskLevel.Low, currentRiskLevel: RiskLevel.High },
          ],
        },
      },
      {
        exception: new pluginRuntime.PluginConsentActRequiredSetError(
          'sample',
          ['plugin|sample|a'],
          ['plugin|sample|b'],
        ),
        status: Http.UnprocessableEntity,
        code: 'PLUGIN_CONSENT_ACT_REQUIRED_SET',
        key: 'consent_act_required_set',
        fields: { slug: 'sample', missingSlugs: ['plugin|sample|a'], refusedSlugs: ['plugin|sample|b'] },
      },
      {
        exception: new pluginRuntime.PluginConsentActAnswerError('sample', 'duplicate', ['plugin|sample|a']),
        status: Http.UnprocessableEntity,
        code: 'PLUGIN_CONSENT_ACT_ANSWER',
        key: 'consent_act_answer',
        fields: { slug: 'sample', rule: 'duplicate', permissionSlugs: ['plugin|sample|a'] },
      },
      {
        exception: new pluginRuntime.PluginConsentActUngrantableError('sample', [
          { permissionSlug: 'read:all', cause: 'wildcard_subject' },
        ]),
        status: Http.Conflict,
        code: 'PLUGIN_CONSENT_ACT_UNGRANTABLE',
        key: 'consent_act_ungrantable',
        fields: { slug: 'sample', permissions: [{ permissionSlug: 'read:all', cause: 'wildcard_subject' }] },
      },
      {
        exception: new pluginRuntime.PluginConsentActNoUserScopeError('sample'),
        status: Http.UnprocessableEntity,
        code: 'PLUGIN_CONSENT_ACT_NO_USER_SCOPE',
        key: 'consent_act_no_user_scope',
        fields: { slug: 'sample' },
      },
      {
        exception: new pluginRuntime.PluginConsentActUnitOffError('sample', 'Household'),
        status: Http.Conflict,
        code: 'PLUGIN_CONSENT_ACT_UNIT_OFF',
        key: 'consent_act_unit_off',
        fields: { slug: 'sample', scopeType: 'Household' },
      },
      // A write that stores a presentation named a locale this server does
      // not support (#1301).
      {
        exception: new pluginRuntime.PluginConsentActLocaleError('xx'),
        status: Http.UnprocessableEntity,
        code: 'PLUGIN_CONSENT_ACT_LOCALE',
        key: 'consent_act_locale',
        fields: { locale: 'xx' },
      },
    ])('renders $code with its status and fields (#1150)', ({ exception, status, code, key, fields }) => {
      filter.catch(exception, host);

      expect(rendered().getStatus()).toBe(status);
      expect(body()).toEqual(expect.objectContaining({ code, message: `t:errors.plugin.${key}`, ...fields }));
    });
  });

  // A plugin's activity read (#67): an unknown plugin, or a range it can't read.
  describe('plugin activity reads (#67)', () => {
    it('renders an unknown plugin as 404 with its slug (#67)', () => {
      filter.catch(new pluginRuntime.PluginActivityNotFoundError('sample'), host);

      expect(rendered().getStatus()).toBe(Http.NotFound);
      expect(body()).toEqual(
        expect.objectContaining({
          code: 'PLUGIN_ACTIVITY_NOT_FOUND',
          message: 't:errors.plugin.activity_not_found',
          slug: 'sample',
        }),
      );
      expect(translate).toHaveBeenCalledWith(
        expect.stringContaining('errors.plugin.activity_not_found'),
        expect.objectContaining({ args: { slug: 'sample' } }),
      );
    });

    it.each([
      ['from_after_to', 'activity_range_from_after_to'],
      ['from_too_old', 'activity_range_from_too_old'],
      ['span_too_long', 'activity_range_span_too_long'],
      ['to_in_future', 'activity_range_to_in_future'],
    ] as const)('says why a %s range was refused, as 400 (#67)', (reason, key) => {
      filter.catch(new pluginRuntime.PluginActivityRangeError(reason), host);

      expect(rendered().getStatus()).toBe(Http.BadRequest);
      expect(body()['code']).toBe('PLUGIN_ACTIVITY_RANGE');
      expect(body()['message']).toBe(`t:errors.plugin.${key}`);
      expect(body()['reason']).toBe(reason);
    });
  });

  describe('vocabulary completeness', () => {
    /**
     * Error classes the runtime exports that never surface through the
     * consent-collection endpoints this filter serves:
     * - the loader errors below surface at boot and through #79 diagnostics —
     *   the loader quarantines instead of throwing to a request path. The two
     *   directory errors are not among them: the plugin inventory, the staged
     *   update's approval and the install ingress reach the directory
     *   resolver, so this filter maps both (#1094);
     * - UnknownActorKindError guards the CLS actor projection inside plugin
     *   code paths, not a consent request;
     * - PluginProcessProductMissingError and PluginsRootWildcardError fail
     *   the boot of a process that can't start a separate process for a
     *   category it loads (#197);
     * - PluginProcessExitedError fails a call to a plugin whose separate
     *   process has exited, on the coordinator's gateway gRPC protocol,
     *   which answers it UNAVAILABLE (#197).
     */
    const NON_CONSENT_SURFACE_ERRORS = new Set([
      'PluginEntrypointError',
      'PluginModuleShapeError',
      'PluginDiskVersionMismatchError',
      'PluginProductShapeError',
      'PluginEmitNotDeclaredError',
      'PluginProcessExitedError',
      'PluginProcessProductMissingError',
      'PluginsRootWildcardError',
      'UnknownActorKindError',
    ]);

    const artifactErrors = (): string[] =>
      Object.entries(pluginArtifacts)
        .filter(
          ([, candidate]) =>
            typeof candidate === 'function' && (candidate as { prototype?: unknown }).prototype instanceof Error,
        )
        .map(([exportName]) => exportName);

    const INSTALL_INGRESS_ERRORS = new Set([
      ...artifactErrors(),
      PluginArtifactSourceError.name,
      PluginArtifactUploadInvalidError.name,
    ]);

    it('maps every consent-surface error class the runtime exports', () => {
      // Every exported Error subclass, whatever it is named — a name-pattern
      // filter would let an unconventionally-named error skip the guard.
      const exported = Object.entries(pluginRuntime)
        .filter(
          ([, candidate]) =>
            typeof candidate === 'function' && (candidate as { prototype?: unknown }).prototype instanceof Error,
        )
        .map(([exportName]) => exportName)
        .filter((exportName) => !NON_CONSENT_SURFACE_ERRORS.has(exportName));

      // The install ingress's own classes have their completeness test below.
      const caught = new Set(
        PLUGIN_EXCEPTION_FILTER_CATCHES.map((ctor) => ctor.name).filter((name) => !INSTALL_INGRESS_ERRORS.has(name)),
      );

      // A new consent-surface error exported from @bge/plugin fails here until
      // this filter maps it — the status decision must be made, not defaulted.
      expect(exported.sort()).toEqual([...caught].sort());
    });
  });

  describe('install ingress completeness (#1094)', () => {
    it('catches every Error class the plugin artifacts lib exports, and the API lib source and upload errors (#1094)', () => {
      const exported = Object.entries(pluginArtifacts)
        .filter(
          ([, candidate]) =>
            typeof candidate === 'function' && (candidate as { prototype?: unknown }).prototype instanceof Error,
        )
        .map(([exportName]) => exportName);
      const caught = new Set(PLUGIN_EXCEPTION_FILTER_CATCHES.map((ctor) => ctor.name));

      expect(exported.length).toBeGreaterThan(0);
      // Collected, so a failure names the class that was left unmapped.
      const unmapped = [...exported, PluginArtifactSourceError.name, PluginArtifactUploadInvalidError.name].filter(
        (name) => !caught.has(name),
      );
      expect(unmapped).toEqual([]);
    });
  });
});
