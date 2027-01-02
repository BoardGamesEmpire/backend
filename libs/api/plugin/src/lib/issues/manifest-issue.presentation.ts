import type { I18nPath } from '@bge/i18n';
import type { DiagnosticParams, ManifestIssue, ManifestWarning } from '@boardgamesempire/plugin-manifest';
import { ManifestErrorCode, ManifestWarningCode, PLUGIN_PERMISSION_DELIMITER } from '@boardgamesempire/plugin-manifest';
import type { DiagnosticCopy, Translated } from './value-copy';
import { diagnosticMessage, valueProblemCopy } from './value-copy';

const scopeIncoherentCopy = ({ reason }: DiagnosticParams): I18nPath => {
  switch (reason) {
    case 'household-settings':
      return 'errors.plugin_manifest.scope_incoherent_household_settings';
    case 'user-settings':
      return 'errors.plugin_manifest.scope_incoherent_user_settings';
    default:
      return 'errors.plugin_manifest.scope_incoherent_household_consent';
  }
};

const outboundDomainSettingCopy = ({ reason }: DiagnosticParams): I18nPath => {
  switch (reason) {
    case 'secret':
      return 'errors.plugin_manifest.outbound_domain_setting_secret';
    case 'undeclared':
      return 'errors.plugin_manifest.outbound_domain_setting_undeclared';
    default:
      return 'errors.plugin_manifest.outbound_domain_setting_not_a_host';
  }
};

/** A plugin's name goes in front of a permission with vertical bars now, and with `plugin:` in older manifests. */
const permissionCheckShapeCopy = ({ reason, slug }: DiagnosticParams): I18nPath => {
  if (reason !== 'prefixed') {
    return 'errors.plugin_manifest.permission_check_shape_malformed';
  }

  return typeof slug === 'string' && slug.includes(PLUGIN_PERMISSION_DELIMITER)
    ? 'errors.plugin_manifest.permission_check_shape_prefixed'
    : 'errors.plugin_manifest.permission_check_shape_old_prefix';
};

const versionNotCanonicalCopy = ({ reason, suggestion }: DiagnosticParams): I18nPath => {
  if (reason !== 'build-metadata') {
    return 'errors.plugin_manifest.version_not_canonical_rewritten';
  }

  return suggestion === undefined
    ? 'errors.plugin_manifest.version_not_canonical_build_metadata'
    : 'errors.plugin_manifest.version_not_canonical_build_metadata_suggestion';
};

/**
 * One text per error code, so a code added without text fails the type check
 * (#1173). The reader is a server admin who did not write the plugin, so the
 * texts say what is wrong with it, not what the validator does.
 */
const MANIFEST_ISSUE_COPY: Readonly<Record<ManifestErrorCode, DiagnosticCopy>> = {
  [ManifestErrorCode.BGE_COMPAT_INVALID_RANGE]: 'errors.plugin_manifest.bge_compat_invalid_range',
  [ManifestErrorCode.BGE_COMPAT_UNSATISFIED]: 'errors.plugin_manifest.bge_compat_unsatisfied',
  [ManifestErrorCode.CRON_INVALID]: 'errors.plugin_manifest.cron_invalid',
  [ManifestErrorCode.EVENT_EMIT_DUPLICATE]: 'errors.plugin_manifest.event_emit_duplicate',
  [ManifestErrorCode.EVENT_EMIT_NAMESPACE]: 'errors.plugin_manifest.event_emit_namespace',
  [ManifestErrorCode.EVENT_NAME_INVALID]: 'errors.plugin_manifest.event_name_invalid',
  [ManifestErrorCode.EVENT_SUBSCRIBE_DUPLICATE]: 'errors.plugin_manifest.event_subscribe_duplicate',
  [ManifestErrorCode.EXECUTION_MODE_UNSUPPORTED]: 'errors.plugin_manifest.execution_mode_unsupported',
  [ManifestErrorCode.FEATURE_NAME_DUPLICATE]: 'errors.plugin_manifest.feature_name_duplicate',
  [ManifestErrorCode.FEATURE_REF_UNKNOWN]: 'errors.plugin_manifest.feature_ref_unknown',
  [ManifestErrorCode.LOCALE_DEFAULT_MISSING]: 'errors.plugin_manifest.locale_default_missing',
  [ManifestErrorCode.LOCALE_TAG_INVALID]: 'errors.plugin_manifest.locale_tag_invalid',
  [ManifestErrorCode.OUTBOUND_DOMAIN_DUPLICATE]: 'errors.plugin_manifest.outbound_domain_duplicate',
  [ManifestErrorCode.OUTBOUND_DOMAIN_INVALID]: 'errors.plugin_manifest.outbound_domain_invalid',
  [ManifestErrorCode.OUTBOUND_DOMAIN_SETTING_INVALID]: outboundDomainSettingCopy,
  [ManifestErrorCode.OWN_TABLE_DUPLICATE]: 'errors.plugin_manifest.own_table_duplicate',
  [ManifestErrorCode.OWN_TABLE_NAME_INVALID]: 'errors.plugin_manifest.own_table_name_invalid',
  [ManifestErrorCode.PERMISSION_CHECK_DUPLICATE]: 'errors.plugin_manifest.permission_check_duplicate',
  [ManifestErrorCode.PERMISSION_CHECK_SHAPE]: permissionCheckShapeCopy,
  [ManifestErrorCode.PERMISSION_DECLARE_DUPLICATE]: 'errors.plugin_manifest.permission_declare_duplicate',
  [ManifestErrorCode.QUEUE_DUPLICATE]: 'errors.plugin_manifest.queue_duplicate',
  [ManifestErrorCode.QUEUE_NAMESPACE]: 'errors.plugin_manifest.queue_namespace',
  [ManifestErrorCode.QUEUE_NAME_INVALID]: 'errors.plugin_manifest.queue_name_invalid',
  [ManifestErrorCode.REASON_TRIVIAL]: ({ locale }) =>
    locale === undefined ? 'errors.plugin_manifest.reason_trivial' : 'errors.plugin_manifest.reason_trivial_localized',
  [ManifestErrorCode.SCHEDULE_NAME_DUPLICATE]: 'errors.plugin_manifest.schedule_name_duplicate',
  [ManifestErrorCode.SCHEDULE_NAME_INVALID]: 'errors.plugin_manifest.schedule_name_invalid',
  [ManifestErrorCode.SCHEMA_INVALID]: valueProblemCopy,
  [ManifestErrorCode.SCOPE_INCOHERENT]: scopeIncoherentCopy,
  [ManifestErrorCode.SECRET_NAME_DUPLICATE]: 'errors.plugin_manifest.secret_name_duplicate',
  [ManifestErrorCode.SECRET_NAME_INVALID]: 'errors.plugin_manifest.secret_name_invalid',
  [ManifestErrorCode.SECRET_NAME_RESERVED]: 'errors.plugin_manifest.secret_name_reserved',
  [ManifestErrorCode.SECRET_NAME_SHADOWS_SETTING]: 'errors.plugin_manifest.secret_name_shadows_setting',
  [ManifestErrorCode.SETTING_NAME_RESERVED]: 'errors.plugin_manifest.setting_name_reserved',
  [ManifestErrorCode.SLUG_RESERVED]: 'errors.plugin_manifest.slug_reserved',
  [ManifestErrorCode.TOPIC_NAME_DUPLICATE]: 'errors.plugin_manifest.topic_name_duplicate',
  [ManifestErrorCode.UPDATE_CHECK_URL_INVALID]: 'errors.plugin_manifest.update_check_url_invalid',
  [ManifestErrorCode.VERSION_INVALID]: 'errors.plugin_manifest.version_invalid',
  [ManifestErrorCode.VERSION_NOT_CANONICAL]: versionNotCanonicalCopy,
};

/** One text per warning code, as for the errors (#1173). */
const MANIFEST_WARNING_COPY: Readonly<Record<ManifestWarningCode, DiagnosticCopy>> = {
  [ManifestWarningCode.IN_PROCESS_REQUESTED]: 'errors.plugin_manifest.in_process_requested',
  [ManifestWarningCode.REQUIRED_UNIT_SCOPE_PERMISSION]: 'errors.plugin_manifest.required_unit_scope_permission',
  [ManifestWarningCode.REQUIRED_UNIT_SCOPE_PERMISSION_INTRODUCED]: ({ majorBumped }) =>
    majorBumped === true
      ? 'errors.plugin_manifest.required_unit_scope_permission_introduced_major'
      : 'errors.plugin_manifest.required_unit_scope_permission_introduced_minor',
};

/** Plugin manifest issues as a response carries them: every field as it is, with the text left for the edge to render (#1173). */
export const presentManifestIssues = (issues: readonly ManifestIssue[]): Translated<ManifestIssue>[] =>
  issues.map((issue) => ({ ...issue, message: diagnosticMessage(MANIFEST_ISSUE_COPY[issue.code], issue.params) }));

/** Plugin manifest warnings, as {@link presentManifestIssues} presents issues (#1173). */
export const presentManifestWarnings = (warnings: readonly ManifestWarning[]): Translated<ManifestWarning>[] =>
  warnings.map((warning) => ({
    ...warning,
    message: diagnosticMessage(MANIFEST_WARNING_COPY[warning.code], warning.params),
  }));
