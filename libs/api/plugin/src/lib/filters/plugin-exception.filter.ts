import { AuditContextService } from '@bge/actor-context';
import { alreadyTellsHouseholdsApart } from '@bge/household';
import {
  CodedHttpException,
  I18nMessage,
  I18nPath,
  I18nTranslations,
  t,
  toErrorCode,
  translateException,
} from '@bge/i18n';
import { AbilityService } from '@bge/permissions';
import type { PluginActivityRangeRefusal } from '@bge/plugin';
import {
  cutText,
  PluginActivityNotFoundError,
  PluginActivityRangeError,
  PluginConfigSchemaUnusableError,
  PluginConfigValidationError,
  PluginConsentActAnswerError,
  PluginConsentActLocaleError,
  PluginConsentActNoUserScopeError,
  PluginConsentActRequiredSetError,
  PluginConsentActStaleError,
  PluginConsentActUngrantableError,
  PluginConsentActUnitOffError,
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
  PluginInventoryNotFoundError,
  PluginInventoryTombstonedError,
  PluginLifecycleAuthorityError,
  PluginLifecycleManifestError,
  PluginLifecycleNotFoundError,
  PluginLifecyclePluginChangedError,
  PluginLifecycleTombstonedError,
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
import type {
  AdvisoryConfirmationProblem,
  PluginArtifactChecksumSource,
  PluginArtifactDownloadFailure,
  PluginArtifactLinkRefusal,
  PluginArtifactLinkSource,
  PluginRegistryUnreachableReason,
} from '@bge/plugin-artifacts';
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
import type { PluginArchiveRule, PluginSettingsPart } from '@boardgamesempire/plugin-manifest';
import { ArgumentsHost, Catch, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Http } from '@status/codes';
import { I18nService } from 'nestjs-i18n';
import { presentManifestIssues } from '../issues/manifest-issue.presentation';
import { presentSettingsIssues } from '../issues/settings-issue.presentation';
import { PluginArtifactSourceError } from '../plugin-artifact-source.error';
import { PluginArtifactUploadInvalidError } from '../upload/plugin-artifact-upload-invalid.error';

/**
 * How one plugin domain error renders over HTTP: the status, the localized
 * copy, and the machine-readable fields the response body carries BESIDE the
 * message. For the confirmation-challenge errors those fields are the
 * error's own prompt inputs — the client re-submits from them; the endpoint
 * never recomputes the expectation.
 *
 * Wire naming: when a body names the plugin's slug, the field is `slug`,
 * whatever the runtime error calls it (`slug` on install/update,
 * `pluginSlug` on consent and read errors) — one 410/422 client handler must
 * work for all of them. The consent paths are slug-addressed, so every
 * not-found body carries `slug` too.
 *
 * `operatorActionable: true` marks errors an operator must act on —
 * server-state failures the caller cannot fix (stored-manifest
 * re-validation failure, a shadowed parser build): they log loud at error
 * level.
 */
interface PluginErrorRendering {
  fields?: Record<string, unknown>;

  /**
   * What the operator's log carries in place of `fields`, for a rendering
   * whose fields hold text the edge has yet to translate (#1173). The log
   * keeps the English.
   */
  logFields?: Record<string, unknown>;

  message: I18nMessage;
  operatorActionable?: boolean;
  status: Http;
}

type ErrorCtor<E extends Error> = new (...args: never[]) => E;

type RendererMap = ReadonlyMap<ErrorCtor<Error>, (exception: Error) => PluginErrorRendering>;

/**
 * One message per reason, so the copy tells the server admin what to fix
 * (#1094). The keys are spelled out, not built from the reason, so a renamed
 * key fails the type check; the record fails it for a reason added without
 * copy.
 */
const ARCHIVE_RULE_COPY: Readonly<Record<PluginArchiveRule, I18nPath>> = {
  'not-gzip': 'errors.plugin.artifact_archive_not_gzip',
  corrupt: 'errors.plugin.artifact_archive_corrupt',
  'entry-type': 'errors.plugin.artifact_archive_entry_type',
  'unsafe-path': 'errors.plugin.artifact_archive_unsafe_path',
  'top-level': 'errors.plugin.artifact_archive_top_level',
  'entry-count': 'errors.plugin.artifact_archive_entry_count',
  'extracted-size': 'errors.plugin.artifact_archive_extracted_size',
  'required-file': 'errors.plugin.artifact_archive_required_file',
  'manifest-slug': 'errors.plugin.artifact_archive_manifest_slug',
  'manifest-size': 'errors.plugin.artifact_archive_manifest_size',
};

const ARCHIVE_ENTRY_FIELD_MAX_LENGTH = 200;

/** One message per reason a plugin activity range is refused, so the copy says what to change (#67). */
const ACTIVITY_RANGE_COPY: Readonly<Record<PluginActivityRangeRefusal, I18nPath>> = {
  from_after_to: 'errors.plugin.activity_range_from_after_to',
  from_too_old: 'errors.plugin.activity_range_from_too_old',
  span_too_long: 'errors.plugin.activity_range_span_too_long',
  to_in_future: 'errors.plugin.activity_range_to_in_future',
};

/**
 * One message per settings part, so the copy names the part in the reader's
 * language, not as an English token (#581).
 */
const SETTINGS_UNDECLARED_COPY: Readonly<Record<PluginSettingsPart, I18nPath>> = {
  household: 'errors.plugin.settings_undeclared_household',
  server: 'errors.plugin.settings_undeclared_server',
  user: 'errors.plugin.settings_undeclared_user',
};

/**
 * One message per reason a link was refused, and per whose link it is (#1864).
 * A server admin who picked a registry entry has no link to correct, so that
 * copy says the plugin registry lists it and what to do instead.
 */
const LINK_REFUSAL_COPY: Readonly<
  Record<PluginArtifactLinkSource, Readonly<Record<PluginArtifactLinkRefusal, I18nPath>>>
> = {
  given: {
    'invalid-link': 'errors.plugin.artifact_link_refused_invalid_link',
    'blocked-by-policy': 'errors.plugin.artifact_link_refused_blocked_by_policy',
    'redirect-blocked': 'errors.plugin.artifact_link_refused_redirect_blocked',
    'too-many-redirects': 'errors.plugin.artifact_link_refused_too_many_redirects',
  },
  'registry-entry': {
    'invalid-link': 'errors.plugin.artifact_link_refused_invalid_link_registry_entry',
    'blocked-by-policy': 'errors.plugin.artifact_link_refused_blocked_by_policy_registry_entry',
    'redirect-blocked': 'errors.plugin.artifact_link_refused_redirect_blocked_registry_entry',
    'too-many-redirects': 'errors.plugin.artifact_link_refused_too_many_redirects_registry_entry',
  },
};

/** One message per way an advisory confirmation can miss, so the copy says what to do (#1095). */
const ADVISORY_CONFIRMATION_COPY: Readonly<Record<AdvisoryConfirmationProblem, I18nPath>> = {
  packages: 'errors.plugin.advisory_confirmation_packages',
  'skip-not-needed': 'errors.plugin.advisory_confirmation_skip_not_needed',
  'skip-required': 'errors.plugin.advisory_confirmation_skip_required',
};

/**
 * One message per whose checksum a plugin artifact failed to match (#1097). A
 * checksum a registry entry lists is not one the server admin typed, so its
 * copy does not tell them to check the link or file they chose.
 */
const CHECKSUM_MISMATCH_COPY: Readonly<Record<PluginArtifactChecksumSource, I18nPath>> = {
  given: 'errors.plugin.artifact_checksum_mismatch',
  'registry-entry': 'errors.plugin.artifact_checksum_mismatch_registry_entry',
};

/** One message per reason a download failed, and per whose link it is, as for a refused link (#1864). */
const DOWNLOAD_FAILURE_COPY: Readonly<
  Record<PluginArtifactLinkSource, Readonly<Record<PluginArtifactDownloadFailure, I18nPath>>>
> = {
  given: {
    'upstream-status': 'errors.plugin.artifact_download_failed_upstream_status',
    unreachable: 'errors.plugin.artifact_download_failed_unreachable',
    timeout: 'errors.plugin.artifact_download_failed_timeout',
  },
  'registry-entry': {
    'upstream-status': 'errors.plugin.artifact_download_failed_upstream_status_registry_entry',
    unreachable: 'errors.plugin.artifact_download_failed_unreachable_registry_entry',
    timeout: 'errors.plugin.artifact_download_failed_timeout_registry_entry',
  },
};

/**
 * One message per reason a plugin registry could not be read (#1097). Each
 * ends by saying that installing by link or upload still works. The keys are
 * spelled out, as the download copy's are, so a renamed key fails the type
 * check and a reason added without copy fails the record.
 */
const REGISTRY_UNREACHABLE_COPY: Readonly<Record<PluginRegistryUnreachableReason, I18nPath>> = {
  'blocked-by-policy': 'errors.plugin.registry_unreachable_blocked_by_policy',
  'invalid-link': 'errors.plugin.registry_unreachable_invalid_link',
  'redirect-blocked': 'errors.plugin.registry_unreachable_redirect_blocked',
  timeout: 'errors.plugin.registry_unreachable_timeout',
  'too-large': 'errors.plugin.registry_unreachable_too_large',
  'too-many-redirects': 'errors.plugin.registry_unreachable_too_many_redirects',
  unreachable: 'errors.plugin.registry_unreachable_unreachable',
  'upstream-status': 'errors.plugin.registry_unreachable_upstream_status',
};

/**
 * Assembles the class → rendering table in one expression, so the `@Catch`
 * list derived from its keys can never observe a partially-built map: a class
 * cannot be caught without a rendering or rendered without being caught, and
 * splitting renderings across files later cannot introduce an import-order
 * hazard without breaking this function's compile.
 */
function buildRenderers(): RendererMap {
  const map = new Map<ErrorCtor<Error>, (exception: Error) => PluginErrorRendering>();

  function renders<E extends Error>(ctor: ErrorCtor<E>, render: (exception: E) => PluginErrorRendering): void {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a renderer is stored under its own class and only receives that class's instances, a pairing a Map's types can't hold (#1321)
    map.set(ctor as ErrorCtor<Error>, render as (exception: Error) => PluginErrorRendering);
  }

  // Install and update raise the same rejection shapes with their own classes
  // and copy; these factories keep each pair's status and field set identical
  // by construction, so the two flows cannot drift apart field-by-field.

  const forbiddenPermission =
    (key: I18nPath) =>
    (
      exception: PluginInstallForbiddenPermissionError | PluginUpdateForbiddenPermissionError,
    ): PluginErrorRendering => ({
      status: Http.Forbidden,
      message: t(key, { permissionSlug: exception.permissionSlug }),
      fields: { slug: exception.slug, permissionSlug: exception.permissionSlug },
    });

  const criticalConfirmation =
    (key: I18nPath) =>
    (
      exception: PluginInstallCriticalConfirmationError | PluginUpdateCriticalConfirmationError,
    ): PluginErrorRendering => ({
      status: Http.Conflict,
      message: t(key),
      fields: {
        slug: exception.slug,
        expectedSlugs: exception.expectedSlugs,
        receivedSlugs: exception.receivedSlugs,
      },
    });

  const staticAnalysisChallenge =
    (key: I18nPath) =>
    (exception: PluginInstallStaticAnalysisError | PluginUpdateStaticAnalysisError): PluginErrorRendering => ({
      status: Http.Conflict,
      message: t(key),
      fields: {
        slug: exception.slug,
        findings: exception.findings,
        unacknowledgedSpecifiers: exception.unacknowledgedSpecifiers,
        unexpectedSpecifiers: exception.unexpectedSpecifiers,
      },
    });

  // An activation or a reinstall replaced the active plugin manifest between
  // the request's read and its transaction, so every judgment it derived from
  // the plugin manifest is stale (#368, #578). `kind` names which writer moved
  // it — a reinstall also purged consent, which the client may want to say out
  // loud — and the version pair makes the retry informed rather than a blind
  // repeat. The pair alone distinguishes nothing: it is equal for a
  // same-version reinstall AND for the A→B→A activation the content comparison
  // catches, so `kind` is what says whether consent survived.
  const manifestMoveConflict =
    (key: I18nPath) =>
    (exception: PluginUnitPluginChangedError | PluginLifecyclePluginChangedError): PluginErrorRendering => ({
      status: Http.Conflict,
      message: t(key, { slug: exception.pluginSlug }),
      fields: {
        slug: exception.pluginSlug,
        kind: exception.kind,
        expectedVersion: exception.expectedVersion,
        actualVersion: exception.actualVersion,
      },
    });

  const unknownCorePermissions =
    (key: I18nPath) =>
    (
      exception: PluginInstallUnknownCorePermissionError | PluginUpdateUnknownCorePermissionError,
    ): PluginErrorRendering => ({
      status: Http.UnprocessableEntity,
      message: t(key),
      fields: { slug: exception.slug, missingSlugs: exception.missingSlugs },
    });

  // A household deleted while a write to it was in flight (#548). The household
  // routes' own copy and status, so losing the race to a delete reads exactly
  // like arriving after it, when the liveness guard answers first (#553). Only
  // for an actor that guard would answer: the filter hands anyone else the
  // admin check's 403 instead (`PluginExceptionFilter.asTheActorSeesIt`).
  const householdNotFound = (exception: PluginUnitHouseholdNotFoundError): PluginErrorRendering => ({
    status: Http.NotFound,
    message: t('errors.household.not_found', { id: exception.householdId }),
    fields: { householdId: exception.householdId },
  });

  // The re-validation issues describe the plugin's own stored manifest, not
  // infrastructure state — admin-diagnosable, so they render (class docs on
  // the three stored-manifest errors say exactly this).
  const storedManifestInvalid = (
    exception:
      | PluginFeatureStateManifestError
      | PluginConsentPresentationManifestError
      | PluginLifecycleManifestError
      | PluginUnitManifestError
      | PluginInventoryManifestError,
  ): PluginErrorRendering => ({
    status: Http.InternalServerError,
    message: t('errors.plugin.stored_manifest_invalid', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug, issues: presentManifestIssues(exception.issues ?? []) },
    logFields: { slug: exception.pluginSlug, issues: exception.issues ?? [] },
    operatorActionable: true,
  });

  // ─── 403 — authority failures and categorical exclusions ─────────────────

  renders(PluginInstallAuthorityError, () => ({
    status: Http.Forbidden,
    message: t('errors.plugin.install_authority'),
  }));

  renders(PluginUpdateAuthorityError, () => ({
    status: Http.Forbidden,
    message: t('errors.plugin.update_authority'),
  }));

  renders(PluginLifecycleAuthorityError, () => ({
    status: Http.Forbidden,
    message: t('errors.plugin.lifecycle_authority'),
  }));

  renders(PluginUnitAuthorityError, () => ({
    status: Http.Forbidden,
    message: t('errors.plugin.unit_authority'),
  }));

  renders(PluginInstallForbiddenPermissionError, forbiddenPermission('errors.plugin.install_forbidden_permission'));
  renders(PluginUpdateForbiddenPermissionError, forbiddenPermission('errors.plugin.update_forbidden_permission'));

  // ─── 404 — unknown plugin ─────────────────────────────────────────────────

  renders(PluginUpdatePluginNotFoundError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.update_not_found', { slug: exception.slug }),
    fields: { slug: exception.slug },
  }));

  renders(PluginConsentPresentationNotFoundError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.presentation_not_found', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug },
  }));

  // A household or user asked for the staged consent surface to pre-consent,
  // and nothing is staged (#1150): that surface does not exist.
  renders(PluginConsentPresentationNoStagedUpdateError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.consent_presentation_no_staged_update', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug },
  }));

  renders(PluginLifecycleNotFoundError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.lifecycle_not_found', { slug: exception.slug }),
    fields: { slug: exception.slug },
  }));

  renders(PluginUnitPluginNotFoundError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.unit_plugin_not_found', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug },
  }));

  renders(PluginUnitHouseholdNotFoundError, householdNotFound);

  // A unit with no enablement row is addressed state that does not exist —
  // a 404 on the unit, distinct from the plugin-level 404 above, and the
  // scopeType tells one client handler which axis to prompt for (either
  // unit's row comes from its switch-on, a consent act, #1150).
  renders(PluginUnitNotEnrolledError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.unit_not_enrolled', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug, scopeType: exception.scopeType },
  }));

  renders(PluginFeatureStateNotFoundError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.feature_state_not_found', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug },
  }));

  renders(PluginInventoryNotFoundError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.inventory_not_found', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug },
  }));

  // Only a slug with no row at all: an uninstalled plugin's history is still
  // read, so there is no 410 beside this one (#67).
  renders(PluginActivityNotFoundError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.activity_not_found', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug },
  }));

  // ─── 410 — tombstoned (the record exists and says so; not a 404) ─────────

  renders(PluginUpdateTombstonedError, (exception) => ({
    status: Http.Gone,
    message: t('errors.plugin.update_tombstoned', { slug: exception.slug }),
    fields: { slug: exception.slug, uninstalledAt: exception.uninstalledAt },
  }));

  renders(PluginConsentPresentationTombstonedError, (exception) => ({
    status: Http.Gone,
    message: t('errors.plugin.presentation_tombstoned', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug, uninstalledAt: exception.uninstalledAt },
  }));

  renders(PluginLifecycleTombstonedError, (exception) => ({
    status: Http.Gone,
    message: t('errors.plugin.lifecycle_tombstoned', { slug: exception.slug }),
    fields: { slug: exception.slug, uninstalledAt: exception.uninstalledAt },
  }));

  renders(PluginUnitPluginTombstonedError, (exception) => ({
    status: Http.Gone,
    message: t('errors.plugin.unit_plugin_tombstoned', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug, uninstalledAt: exception.uninstalledAt },
  }));

  renders(PluginFeatureStateTombstonedError, (exception) => ({
    status: Http.Gone,
    message: t('errors.plugin.feature_state_tombstoned', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug, uninstalledAt: exception.uninstalledAt },
  }));

  // Unconditional (D-CH): the list read takes an opt-in flag for tombstones,
  // the single read takes none. `uninstalledAt` rides along so the client can
  // say WHEN without a second request.
  renders(PluginInventoryTombstonedError, (exception) => ({
    status: Http.Gone,
    message: t('errors.plugin.inventory_tombstoned', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug, uninstalledAt: exception.uninstalledAt },
  }));

  // ─── 409 — state conflicts ────────────────────────────────────────────────

  renders(PluginInstallConflictError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.install_conflict', { slug: exception.slug }),
    fields: { slug: exception.slug },
  }));

  // The subclass has its own entry: dispatch walks the prototype chain, so
  // without one it would render the parent's "already installed" copy (#1094).
  renders(PluginReinstallConflictError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.reinstall_conflict', { slug: exception.slug }),
    fields: { slug: exception.slug },
  }));

  // The DataGateway name a data-gateway plugin's row would take is held by
  // another row (#1083). The body names the DataGateway, so the server admin
  // knows which one to rename (deleting it keeps the name); the artifact step
  // reported it ahead.
  renders(PluginInstallDataGatewayNameConflictError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.data_gateway_name_conflict', { slug: exception.slug, name: exception.dataGatewayName }),
    fields: { slug: exception.slug, dataGatewayName: exception.dataGatewayName },
  }));

  renders(PluginInstallPermissionCollisionError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.install_permission_collision', { slug: exception.slug }),
    fields: { slug: exception.slug, collidingSlugs: exception.collidingSlugs },
  }));

  renders(PluginUpdateVersionConflictError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.update_version_conflict', { slug: exception.slug, version: exception.version }),
    fields: { slug: exception.slug, version: exception.version },
  }));

  renders(PluginUpdatePendingConflictError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.update_pending_conflict', {
      slug: exception.slug,
      pendingVersion: exception.pendingVersion,
      incomingVersion: exception.incomingVersion,
    }),
    fields: {
      slug: exception.slug,
      pendingVersion: exception.pendingVersion,
      incomingVersion: exception.incomingVersion,
    },
  }));

  // A server admin chose a separate process for a plugin whose category can't
  // run that way yet; running it in-process or clearing the choice is always
  // accepted (#197).
  renders(PluginExecutionModeUnsupportedError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.execution_mode_unsupported', { category: exception.category }),
    fields: { slug: exception.slug, category: exception.category },
  }));

  // A server admin's separate-process override that the update's category
  // can't honour: clearing the override lets the update through (#197).
  renders(PluginUpdateExecutionModeOverrideUnsupportedError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.update_execution_mode_override_unsupported', { category: exception.category }),
    fields: { slug: exception.slug, category: exception.category },
  }));

  // Another plugin artifact became active while the update was being staged,
  // and its version may be the same number, so the comparison is stale (#1096).
  // The copy says that the active plugin artifact changed, by another update or
  // a reinstall, which version is active now, and that staging again compares
  // the update with what is active.
  renders(PluginUpdateActiveArtifactMovedError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.update_active_artifact_moved', {
      slug: exception.slug,
      activeVersion: exception.activeVersion,
    }),
    fields: {
      slug: exception.slug,
      comparedVersion: exception.comparedVersion,
      activeVersion: exception.activeVersion,
    },
  }));

  // An update that makes the plugin a data-gateway plugin needs a DataGateway
  // name another row holds (#1083). Its own copy, because the next step is to
  // try the update again, where the install's says to install again.
  renders(PluginUpdateDataGatewayNameConflictError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.update_data_gateway_name_conflict', {
      slug: exception.slug,
      name: exception.dataGatewayName,
    }),
    fields: { slug: exception.slug, dataGatewayName: exception.dataGatewayName },
  }));

  renders(PluginUpdateNoPendingError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.update_no_pending', { slug: exception.slug }),
    fields: { slug: exception.slug },
  }));

  // The staging the caller answered is not the current one (#357). The body
  // echoes the id the caller sent, never the current staging's: answering
  // that one takes a fresh read of the staged update, and a review.
  renders(PluginUpdateStagingReplacedError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.update_staging_replaced', { slug: exception.slug }),
    fields: { slug: exception.slug, stagingId: exception.stagingId },
  }));

  // The switch-on settings gate (#323, #1151, #581, #228): a household's or a
  // user's switch-on is refused when the document the unit would hold (the
  // one it sends, its retained one, or an empty one for a unit with no unit
  // enablement) fails the schema of the active manifest's part for the unit,
  // `config.household` or `config.user`, whether or not that part is
  // `required`, or when a required plugin secret of the unit would not be
  // set. Curable state conflict, not a validation error — the request itself
  // was well-formed; `issues` lists the document's violations and a
  // `secret-required` issue for each missing secret, so the client's
  // schema-driven form renders what to fix without a second request.
  //
  // `documentRequired` tells a first switch-on that brought no settings
  // document, where the unit's part is required, from settings that do not
  // fit: its `issues` is empty, and since no secret can stand in for the
  // document, its copy asks for the document itself (#581).
  renders(PluginUnitConfigRequiredError, (exception) => ({
    status: Http.Conflict,
    message: t(
      exception.documentRequired ? 'errors.plugin.unit_config_document_required' : 'errors.plugin.unit_config_required',
      { slug: exception.pluginSlug },
    ),
    fields: {
      slug: exception.pluginSlug,
      issues: presentSettingsIssues(exception.issues),
      documentRequired: exception.documentRequired,
    },
  }));

  // A switch-on refused while the server's settings fail the active schema
  // (#697): the rule reads every household and user unit `unavailable` then,
  // so a switch-on would leave its unit switched on and serving nothing.
  // Curable state conflict, as above, but only a server admin can cure it, so
  // the body names the plugin and nothing a household or user could send.
  renders(PluginServerSettingsRequiredError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.server_settings_required', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug },
  }));

  renders(PluginUnitPluginChangedError, manifestMoveConflict('errors.plugin.unit_plugin_changed'));
  renders(PluginLifecyclePluginChangedError, manifestMoveConflict('errors.plugin.lifecycle_plugin_changed'));

  // ─── consent acts (#1150) ─────────────────────────────────────────────────
  // A household or user switching a plugin on, toggling one requested
  // permission, or reviewing. The two conflicts a reload cures (stale, unit
  // off) and the one only a server admin can cure (ungrantable) are 409; an
  // answer set the request itself got wrong, or a user switch-on of a plugin
  // that asks nothing of a user, is 422.

  // `kind` says whether the plugin manifest moved or a shown risk changed;
  // `staleRisks` names each changed risk, so the client can show the new one.
  renders(PluginConsentActStaleError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.consent_act_stale', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug, kind: exception.kind, staleRisks: exception.staleRisks },
  }));

  renders(PluginConsentActRequiredSetError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t('errors.plugin.consent_act_required_set', { slug: exception.pluginSlug }),
    fields: {
      slug: exception.pluginSlug,
      missingSlugs: exception.missingSlugs,
      refusedSlugs: exception.refusedSlugs,
    },
  }));

  renders(PluginConsentActAnswerError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t('errors.plugin.consent_act_answer', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug, rule: exception.rule, permissionSlugs: exception.permissionSlugs },
  }));

  renders(PluginConsentActUngrantableError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.consent_act_ungrantable', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug, permissions: exception.permissions },
  }));

  // Refused whatever the answers, and no reload cures it: the plugin asks
  // nothing of a user, so a user switch-on would accept nothing (#381).
  renders(PluginConsentActNoUserScopeError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t('errors.plugin.consent_act_no_user_scope', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug },
  }));

  renders(PluginConsentActUnitOffError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.consent_act_unit_off', { slug: exception.pluginSlug }),
    fields: { slug: exception.pluginSlug, scopeType: exception.scopeType },
  }));

  // A write that stores a presentation (a consent act at any scope, an
  // install, an update approval) named a locale this server does not support
  // (#1301). `locale` echoes what was sent, so a client can say which.
  renders(PluginConsentActLocaleError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t('errors.plugin.consent_act_locale', { locale: exception.locale }),
    fields: { locale: exception.locale },
  }));

  // ─── 409 — confirmation challenges (prompt inputs come FROM the error) ───

  renders(PluginInstallCriticalConfirmationError, criticalConfirmation('errors.plugin.install_critical_confirmation'));
  renders(PluginUpdateCriticalConfirmationError, criticalConfirmation('errors.plugin.update_critical_confirmation'));

  renders(PluginInstallStaticAnalysisError, staticAnalysisChallenge('errors.plugin.install_static_analysis'));
  renders(PluginUpdateStaticAnalysisError, staticAnalysisChallenge('errors.plugin.update_static_analysis'));

  // ─── 422 — manifest and semantic validation ───────────────────────────────

  renders(PluginInstallManifestError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t('errors.plugin.install_manifest', { slug: exception.slug }),
    fields: { slug: exception.slug, issues: presentManifestIssues(exception.issues ?? []) },
  }));

  // The update error says WHICH manifest failed, and the mapping follows:
  // 'new' is the submitted manifest (a caller error, plain 422); 'pending'
  // is the stored staged manifest — rejecting the staged update clears the
  // state, so the request stays a 422, but the failure may be drift, so it
  // logs loud; 'active' is the stored active manifest, corrupted server
  // state the caller cannot touch — the same 500 contract as the three
  // stored-manifest read-path errors below.
  renders(PluginUpdateManifestError, (exception) => {
    const { issues = [], slug, source } = exception;
    const fields = { slug, source, issues: presentManifestIssues(issues) };
    const logFields = { slug, source, issues };

    return source === 'active'
      ? {
          status: Http.InternalServerError,
          message: t('errors.plugin.stored_manifest_invalid', { slug }),
          fields,
          logFields,
          operatorActionable: true,
        }
      : {
          status: Http.UnprocessableEntity,
          message: t('errors.plugin.update_manifest', { slug }),
          fields,
          logFields,
          operatorActionable: source === 'pending',
        };
  });

  renders(
    PluginInstallUnknownCorePermissionError,
    unknownCorePermissions('errors.plugin.install_unknown_core_permissions'),
  );
  renders(
    PluginUpdateUnknownCorePermissionError,
    unknownCorePermissions('errors.plugin.update_unknown_core_permissions'),
  );

  renders(PluginUnitScopeError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t('errors.plugin.unit_scope', { slug: exception.pluginSlug, scope: exception.scope }),
    fields: { slug: exception.pluginSlug, scope: exception.scope },
  }));

  // Settings written or read for a kind of consent unit the manifest has no
  // part for (#581): nothing the caller could send makes the write valid, and
  // a read has nothing to show. The scope refusal above runs first, for a
  // plugin with no household surface at all.
  renders(PluginSettingsUndeclaredError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t(SETTINGS_UNDECLARED_COPY[exception.part], { slug: exception.slug }),
    fields: { slug: exception.slug, part: exception.part },
  }));

  renders(PluginConfigValidationError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t('errors.plugin.config_invalid', { slug: exception.slug }),
    fields: { slug: exception.slug, issues: presentSettingsIssues(exception.issues) },
  }));

  // ─── 400 — a plugin activity range the read can't serve (#67) ────────────

  renders(PluginActivityRangeError, (exception) => ({
    status: Http.BadRequest,
    message: t(ACTIVITY_RANGE_COPY[exception.reason]),
    fields: { reason: exception.reason },
  }));

  // ─── 500 — corrupted server state (never a caller error; logged loud) ────

  renders(PluginFeatureStateManifestError, storedManifestInvalid);
  renders(PluginConsentPresentationManifestError, storedManifestInvalid);
  renders(PluginLifecycleManifestError, storedManifestInvalid);
  renders(PluginUnitManifestError, storedManifestInvalid);
  // Reachable only from the SINGLE-plugin read: the list reads degrade the
  // offending row instead of raising (D-CG), so this 500 always describes a
  // response that had exactly one subject.
  renders(PluginInventoryManifestError, storedManifestInvalid);

  // A settings part's schema the server cannot compile passed manifest
  // validation (which never interprets it) and surfaced on first use — the
  // plugin's problem to ship fixed, the operator's to notice, never the
  // caller's (#581).
  renders(PluginConfigSchemaUnusableError, (exception) => ({
    status: Http.InternalServerError,
    message: t('errors.plugin.config_schema_unusable', { slug: exception.slug }),
    fields: { slug: exception.slug, version: exception.version },
    operatorActionable: true,
  }));

  // A plugin's files on the server do not match its record (#1094): its
  // directory is missing, or its layout, slug or checksum is not one the
  // directory resolver accepts. The plugin inventory, the staged update's
  // approval and the install ingress all reach the resolver. The server path
  // and the reason go to the operator's log, never into the body.
  renders(PluginDirectoryLayoutError, (exception) => ({
    status: Http.InternalServerError,
    message: t('errors.plugin.directory_layout', { slug: exception.slug }),
    fields: { slug: exception.slug },
    operatorActionable: true,
  }));

  renders(PluginDirectoryNotFoundError, (exception) => ({
    status: Http.InternalServerError,
    message: t('errors.plugin.directory_not_found', { slug: exception.slug }),
    fields: { slug: exception.slug },
    operatorActionable: true,
  }));

  // ─── The install ingress (#1094) ──────────────────────────────────────────
  // Every field is the error's own. The receiver keeps client values in some
  // (the checksum asked for), and the controller caps them before they get there.

  renders(PluginArtifactChecksumMismatchError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t(CHECKSUM_MISMATCH_COPY[exception.source]),
    fields: { expectedSha256: exception.expectedSha256, actualSha256: exception.actualSha256 },
  }));

  renders(PluginArchiveRefusedError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t(ARCHIVE_RULE_COPY[exception.rule]),
    // An archive's own entry name: cut at the length the error's message cuts it.
    fields: {
      rule: exception.rule,
      entry: exception.entry && cutText(exception.entry, ARCHIVE_ENTRY_FIELD_MAX_LENGTH),
    },
  }));

  renders(PluginArtifactLinkRefusedError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t(LINK_REFUSAL_COPY[exception.source][exception.reason]),
    fields: { reason: exception.reason },
  }));

  renders(PluginArtifactTooLargeError, (exception) => ({
    status: Http.PayloadTooLarge,
    message: t('errors.plugin.artifact_too_large'),
    fields: { limitBytes: exception.limitBytes },
  }));

  renders(PluginArtifactDownloadFailedError, (exception) => ({
    status: Http.BadGateway,
    message: t(DOWNLOAD_FAILURE_COPY[exception.source][exception.reason], {
      upstreamStatus: exception.upstreamStatus,
    }),
    fields: { reason: exception.reason, upstreamStatus: exception.upstreamStatus },
  }));

  renders(PluginArtifactNotFoundError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.artifact_not_found'),
    fields: { sha256: exception.sha256 },
  }));

  // What was confirmed about the advisory check is not what the server holds
  // (#1095). Another server admin may have run the check again, so the body
  // says what it expects now.
  renders(PluginAdvisoryConfirmationError, (exception) => ({
    status: Http.Conflict,
    message: t(ADVISORY_CONFIRMATION_COPY[exception.problem]),
    fields: {
      slug: exception.slug,
      problem: exception.problem,
      expectedPackages: exception.expectedPackages,
      receivedPackages: exception.receivedPackages,
    },
  }));

  // An update staged from another plugin's artifact (#1096).
  renders(PluginArtifactBelongsToAnotherPluginError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.artifact_belongs_to_another_plugin', {
      slug: exception.slug,
      artifactSlug: exception.artifactSlug,
    }),
    fields: { slug: exception.slug, artifactSlug: exception.artifactSlug, sha256: exception.sha256 },
  }));

  renders(PluginArtifactSourceError, (exception) => ({
    status: Http.BadRequest,
    message: t('errors.plugin.artifact_source'),
    fields: { reason: exception.reason },
  }));

  // ─── Plugin registries (#1097) ────────────────────────────────────────────
  // A registry is a convenience, never a gate: every refusal here is one the
  // server admin can route around by installing from a link or a file, and the
  // copy says so. What a registry sent that the server could not read stays in
  // the operator's log, out of the body.

  renders(PluginRegistrySourceNotFoundError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.registry_source_not_found'),
    fields: { registrySlug: exception.registrySlug },
  }));

  renders(PluginRegistrySourceDisabledError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.registry_source_disabled'),
    fields: { registrySlug: exception.registrySlug },
  }));

  renders(PluginRegistrySourceSlugTakenError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.registry_source_slug_taken'),
    fields: { registrySlug: exception.registrySlug },
  }));

  renders(PluginRegistrySourceAddressError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t('errors.plugin.registry_source_address'),
    fields: { reason: exception.reason },
  }));

  renders(PluginRegistrySourceOfficialError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.registry_source_official'),
    fields: { registrySlug: exception.registrySlug },
  }));

  renders(PluginRegistryUnreachableError, (exception) => ({
    status: Http.BadGateway,
    message: t(REGISTRY_UNREACHABLE_COPY[exception.reason], { upstreamStatus: exception.upstreamStatus }),
    fields: {
      registrySlug: exception.registrySlug,
      reason: exception.reason,
      upstreamStatus: exception.upstreamStatus,
    },
  }));

  renders(PluginRegistryIndexMalformedError, (exception) => ({
    status: Http.BadGateway,
    message: t('errors.plugin.registry_index_malformed'),
    fields: { registrySlug: exception.registrySlug },
  }));

  renders(PluginRegistryIdentityMismatchError, (exception) => ({
    status: Http.BadGateway,
    message: t('errors.plugin.registry_identity_mismatch'),
    fields: { registrySlug: exception.registrySlug, indexSlug: exception.indexSlug },
  }));

  renders(PluginRegistrySchemaUnsupportedError, (exception) => ({
    status: Http.BadGateway,
    message: t('errors.plugin.registry_schema_unsupported'),
    fields: { registrySlug: exception.registrySlug, registrySchemaVersion: exception.registrySchemaVersion },
  }));

  renders(PluginRegistryEntryNotFoundError, (exception) => ({
    status: Http.NotFound,
    message: t('errors.plugin.registry_entry_not_found'),
    fields: { registrySlug: exception.registrySlug, slug: exception.slug },
  }));

  renders(PluginRegistryReleaseNotOfferedError, (exception) => ({
    status: Http.Conflict,
    message: t('errors.plugin.registry_release_not_offered'),
    fields: {
      registrySlug: exception.registrySlug,
      slug: exception.slug,
      version: exception.version,
      offeredVersion: exception.offeredVersion,
    },
  }));

  renders(PluginRegistryEntryChecksumMismatchError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t('errors.plugin.registry_entry_checksum_mismatch'),
    fields: {
      registrySlug: exception.registrySlug,
      slug: exception.slug,
      version: exception.version,
      sentSha256: exception.sentSha256,
      listedSha256: exception.listedSha256,
    },
  }));

  renders(PluginRegistryReleaseMismatchError, (exception) => ({
    status: Http.UnprocessableEntity,
    message: t('errors.plugin.registry_release_mismatch'),
    fields: {
      registrySlug: exception.registrySlug,
      field: exception.field,
      listed: exception.listed,
      actual: exception.actual,
    },
  }));

  // The original error's English text stays on the cause, out of the answer.
  renders(PluginArtifactUploadInvalidError, () => ({
    status: Http.BadRequest,
    message: t('errors.plugin.artifact_upload_invalid'),
  }));

  // ─── 503 — static analysis unavailable (operator must act) ───────────────
  // Deliberately no Retry-After: a shadowed parser build never heals on its
  // own, so a backoff hint would be a lie — same choice as the storage
  // filter's misconfiguration 503s (its Retry-After is reserved for the
  // genuinely transient branch).

  renders(PluginStaticAnalysisUnavailableError, (exception) => ({
    status: Http.ServiceUnavailable,
    message: t('errors.plugin.static_analysis_unavailable'),
    fields: { failedCapabilities: exception.failedCapabilities, parserVersion: exception.parserVersion },
    operatorActionable: true,
  }));

  return map;
}

const renderers: RendererMap = buildRenderers();

/**
 * Every error class this filter maps, exported so the vocabulary-completeness
 * spec can assert that no consent-surface error the runtime exports is left
 * to fall through to a generic 500. Spec-only surface — deliberately NOT
 * re-exported from the lib barrel, so restructuring the registry stays a
 * file-local change.
 */
export const PLUGIN_EXCEPTION_FILTER_CATCHES: readonly ErrorCtor<Error>[] = [...renderers.keys()];

/**
 * Translates the plugin domain-error vocabulary (#59 Phase C4) into
 * HTTP statuses, mirroring StorageExceptionFilter: map only what we own,
 * delegate anything else to the base filter. The runtime lib's errors are
 * transport-agnostic on purpose — this filter is the single place the
 * status-code mapping lives.
 *
 * Response bodies are the error envelope (`{ statusCode, error, message,
 * code, …fields }`, #1260). `code` is derived from the domain error's `name`
 * (`PluginConsentActStaleError` → `PLUGIN_CONSENT_ACT_STALE`); the name is a
 * hand-pinned string literal on every runtime error class, so the code
 * survives minification and class renames, letting clients dispatch without
 * parsing copy.
 * Prompt-bearing errors (Critical confirmation, static analysis) spread their
 * own machine-readable fields into the body so the confirmation prompt is
 * rendered FROM the error, never recomputed.
 * The raw English domain message is never surfaced — copy is a localized
 * `t()` marker — but the original error rides as `cause` for server-side
 * logs.
 *
 * Because this is a controller-scoped filter it runs *instead of* the global
 * `I18nExceptionFilter` (Nest picks the most specific matching filter), so it
 * renders the marker itself via {@link translateException}.
 */
@Catch(...renderers.keys())
export class PluginExceptionFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(PluginExceptionFilter.name);

  constructor(
    private readonly i18n: I18nService<I18nTranslations>,
    private readonly auditContext: AuditContextService,
    private readonly abilityService: AbilityService,
  ) {
    super();
  }

  override catch(exception: Error, host: ArgumentsHost): void {
    const shown = this.asTheActorSeesIt(exception);
    const render = this.resolveRenderer(shown);

    // Only reachable for an exception that instanceof-matches @Catch without
    // any mapped ancestor — impossible while the list derives from the map,
    // but the error path must degrade to the base filter, never crash.
    if (!render) {
      super.catch(exception, host);
      return;
    }

    const { status, message, fields, logFields = fields, operatorActionable } = render(shown);

    if (operatorActionable) {
      // The domain message interpolates its own prose detail, but the
      // structured fields (issues[], failedCapabilities, …) don't all fit
      // it — carry them so the log is diagnosable without request replay.
      this.logger.error(
        `${shown.name}: ${shown.message}${logFields ? ` ${JSON.stringify(logFields)}` : ''}`,
        shown.stack,
      );
    }

    // Thrown as any coded refusal is, so the code and the marker win over a
    // renderer field of their name and the body stays translatable (#1260).
    const refusal = new CodedHttpException(status, toErrorCode(shown.name), message, { fields, cause: exception });

    super.catch(translateException(refusal, this.i18n, this.auditContext), host);
  }

  /**
   * A household deleted under a write answers 404 only to an actor the route's
   * liveness guard would answer 404: one every one of whose abilities reads
   * Household (#553). Anyone else, an API key scoped away from households
   * among them, gets the 403 the admin check gives anyone who is not the
   * household's admin, and the status the routes give them once the delete has
   * landed. The 404 would otherwise tell them which household was deleted,
   * and only when their request happened to lose the race.
   *
   * The runtime raises the 404 for the household's own admin, and cannot see
   * abilities (#409), so the rule is applied here, where the status is chosen.
   * The original error stays the response's `cause`, for the logs.
   */
  private asTheActorSeesIt(exception: Error): Error {
    if (
      !(exception instanceof PluginUnitHouseholdNotFoundError) ||
      alreadyTellsHouseholdsApart(this.abilityService.getCurrentAbilities())
    ) {
      return exception;
    }

    return new PluginUnitAuthorityError(this.abilityService.getActingUserId());
  }

  /**
   * `@Catch` matches by `instanceof`, so a SUBCLASS of a mapped error reaches
   * this filter even though it has no entry of its own (the reachable case:
   * a narrowed error declared outside `@bge/plugin`'s export surface, which
   * the vocabulary spec cannot see). Walk the prototype chain so it renders
   * as its nearest mapped ancestor instead of degrading to a generic 500.
   */
  private resolveRenderer(exception: Error): ((exception: Error) => PluginErrorRendering) | undefined {
    let ctor: unknown = exception.constructor;

    while (typeof ctor === 'function') {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a lookup only compares the key, and a constructor that isn't an Error's simply misses (#1321)
      const render = renderers.get(ctor as ErrorCtor<Error>);
      if (render) {
        return render;
      }

      ctor = Object.getPrototypeOf(ctor);
    }

    return undefined;
  }
}
