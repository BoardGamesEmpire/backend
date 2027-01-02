/**
 * Rejection-class taxonomy for manifest validation (#59 "Validation at
 * install" steps 2–9), plus the Phase A audit rules scope coherence
 * and slug reservation. The Phase A namespace codes
 * (PERMISSION_DECLARE_NAMESPACE, PERMISSION_CHECK_FOREIGN_NAMESPACE,
 * PERMISSION_CHECK_UNDECLARED) were retired with the bare-slug grammar: the
 * envelope is generated so declares cannot mis-prefix, cross-plugin checks
 * are inexpressible, and a bare check absent from declares routes to the core
 * partition (its existence check at install, C2, carries a
 * did-you-forget-to-declare hint). One code per class so the install endpoint, the
 * author CLI (#84), and the test matrix all speak the same vocabulary.
 * Structural (zod) failures map to `SCHEMA_INVALID` with the zod path/message
 * preserved per issue.
 */
export enum ManifestErrorCode {
  BGE_COMPAT_INVALID_RANGE = 'BGE_COMPAT_INVALID_RANGE',
  BGE_COMPAT_UNSATISFIED = 'BGE_COMPAT_UNSATISFIED',
  CRON_INVALID = 'CRON_INVALID',
  EVENT_EMIT_DUPLICATE = 'EVENT_EMIT_DUPLICATE',
  EVENT_EMIT_NAMESPACE = 'EVENT_EMIT_NAMESPACE',
  EVENT_NAME_INVALID = 'EVENT_NAME_INVALID',
  EVENT_SUBSCRIBE_DUPLICATE = 'EVENT_SUBSCRIBE_DUPLICATE',
  /** A separate-process request in a category that can't run apart yet (#197, #579). */
  EXECUTION_MODE_UNSUPPORTED = 'EXECUTION_MODE_UNSUPPORTED',
  FEATURE_NAME_DUPLICATE = 'FEATURE_NAME_DUPLICATE',
  FEATURE_REF_UNKNOWN = 'FEATURE_REF_UNKNOWN',
  LOCALE_DEFAULT_MISSING = 'LOCALE_DEFAULT_MISSING',
  LOCALE_TAG_INVALID = 'LOCALE_TAG_INVALID',
  OUTBOUND_DOMAIN_DUPLICATE = 'OUTBOUND_DOMAIN_DUPLICATE',
  OUTBOUND_DOMAIN_INVALID = 'OUTBOUND_DOMAIN_INVALID',
  /** An outbound domain comes from a server setting that can't hold a host (#1293). */
  OUTBOUND_DOMAIN_SETTING_INVALID = 'OUTBOUND_DOMAIN_SETTING_INVALID',
  OWN_TABLE_DUPLICATE = 'OWN_TABLE_DUPLICATE',
  OWN_TABLE_NAME_INVALID = 'OWN_TABLE_NAME_INVALID',
  PERMISSION_CHECK_DUPLICATE = 'PERMISSION_CHECK_DUPLICATE',
  PERMISSION_CHECK_SHAPE = 'PERMISSION_CHECK_SHAPE',
  PERMISSION_DECLARE_DUPLICATE = 'PERMISSION_DECLARE_DUPLICATE',
  QUEUE_DUPLICATE = 'QUEUE_DUPLICATE',
  QUEUE_NAMESPACE = 'QUEUE_NAMESPACE',
  QUEUE_NAME_INVALID = 'QUEUE_NAME_INVALID',
  REASON_TRIVIAL = 'REASON_TRIVIAL',
  SCHEDULE_NAME_DUPLICATE = 'SCHEDULE_NAME_DUPLICATE',
  SCHEDULE_NAME_INVALID = 'SCHEDULE_NAME_INVALID',
  SCHEMA_INVALID = 'SCHEMA_INVALID',
  SCOPE_INCOHERENT = 'SCOPE_INCOHERENT',
  SECRET_NAME_DUPLICATE = 'SECRET_NAME_DUPLICATE',
  SECRET_NAME_INVALID = 'SECRET_NAME_INVALID',
  SECRET_NAME_RESERVED = 'SECRET_NAME_RESERVED',
  SECRET_NAME_SHADOWS_SETTING = 'SECRET_NAME_SHADOWS_SETTING',
  SETTING_NAME_RESERVED = 'SETTING_NAME_RESERVED',
  SLUG_RESERVED = 'SLUG_RESERVED',
  TOPIC_NAME_DUPLICATE = 'TOPIC_NAME_DUPLICATE',
  UPDATE_CHECK_URL_INVALID = 'UPDATE_CHECK_URL_INVALID',
  VERSION_INVALID = 'VERSION_INVALID',
  VERSION_NOT_CANONICAL = 'VERSION_NOT_CANONICAL',
}

/** Non-fatal guidance from manifest validation: `bge-plugin validate`, install and update staging (#84, #197). */
export enum ManifestWarningCode {
  /** An in-process request in a category that runs in its own process by default (#197). */
  IN_PROCESS_REQUESTED = 'IN_PROCESS_REQUESTED',
  REQUIRED_UNIT_SCOPE_PERMISSION = 'REQUIRED_UNIT_SCOPE_PERMISSION',
  REQUIRED_UNIT_SCOPE_PERMISSION_INTRODUCED = 'REQUIRED_UNIT_SCOPE_PERMISSION_INTRODUCED',
}

/**
 * One value a diagnostic's message is built from (#1173). Never an object: a
 * plugin's manifest can put any JSON in a schema, and none of it may reach a
 * client as one.
 */
export type DiagnosticParam = boolean | number | string | readonly string[];

/**
 * The values behind a diagnostic's `message`, so a reader can say the same
 * thing in its own words, or in another language, from the code and these
 * (#1173). Where one code has several texts, `reason` tells them apart.
 */
export type DiagnosticParams = Readonly<Record<string, DiagnosticParam>>;

export interface ManifestIssue {
  readonly code: ManifestErrorCode;

  /** English, for logs and `bge-plugin`. The API answers in the reader's language instead (#1173). */
  readonly message: string;

  readonly params: DiagnosticParams;

  /** JSON-pointer-ish path into the manifest document, e.g. `permissions.checks[2].reason.de`. */
  readonly path: string;
}

export interface ManifestWarning {
  readonly code: ManifestWarningCode;

  /** English, as an issue's is (#1173). */
  readonly message: string;

  readonly params: DiagnosticParams;
  readonly path: string;
}

/**
 * Collect-all aggregate: the validator never fails fast, so a plugin author
 * (or the install endpoint's structured-error response, #59) sees every
 * problem in one round trip instead of whack-a-mole.
 */
export class PluginManifestValidationError extends Error {
  public override readonly name = 'PluginManifestValidationError';

  constructor(public readonly issues: readonly ManifestIssue[]) {
    super(
      `Plugin manifest validation failed with ${issues.length} issue(s): ` +
        issues.map((issue) => `[${issue.code}] ${issue.path}: ${issue.message}`).join('; '),
    );
  }

  /** True when any issue carries the given rejection class. */
  public has(code: ManifestErrorCode): boolean {
    return this.issues.some((issue) => issue.code === code);
  }
}
