import type { DiagnosticParams, ManifestIssue, ManifestWarning } from '../errors.js';
import { ManifestErrorCode, ManifestWarningCode, PluginManifestValidationError } from '../errors.js';
import type { ManifestValidationOptions } from '../manifest-validator.js';
import { validatePluginManifest } from '../manifest-validator.js';
import type { PluginManifest, PluginPermissionRequest } from '../manifest.types.js';
import { compareUnitConsentRequirements } from '../unit-consent-comparison.js';
import { buildPluginManifest } from './manifest-fixture.js';

/** One plugin manifest that raises one error code, and the exact `params` that issue carries (#1173). */
export interface ManifestIssueCase {
  readonly code: ManifestErrorCode;

  /** Tells apart the rows of a code with more than one text. */
  readonly label?: string;

  readonly manifest: unknown;
  readonly options?: Partial<ManifestValidationOptions>;
  readonly params: DiagnosticParams;
}

/** One plugin manifest that raises one warning code, and the exact `params` that warning carries (#1173). */
export interface ManifestWarningCase {
  readonly code: ManifestWarningCode;
  readonly label?: string;
  readonly manifest: PluginManifest;
  readonly options?: Partial<ManifestValidationOptions>;
  readonly params: DiagnosticParams;

  /** The active version's manifest, for a warning that comes from comparing the two. */
  readonly previous?: PluginManifest;
}

const OPTIONS: ManifestValidationOptions = { bgeVersion: '0.3.0', defaultLocale: 'en' };

const REASON = { en: 'Needed so the plugin can do its job.' };

/** The baseline manifest with one field left out. */
const without = (field: keyof PluginManifest): unknown =>
  Object.fromEntries(Object.entries(buildPluginManifest()).filter(([name]) => name !== field));

const withChecks = (checks: PluginPermissionRequest[], declares: string[] = []): PluginManifest =>
  buildPluginManifest({ permissions: { checks, declares } });

const withSecrets = (names: readonly string[], schema: Record<string, unknown> = { type: 'object' }): PluginManifest =>
  buildPluginManifest({
    config: { server: { schema, secrets: names.map((name) => ({ name, label: 'A secret', required: false })) } },
  });

/** The baseline manifest with its one outbound domain taken from the server setting `host`. */
const withHostSetting = (server: Partial<NonNullable<PluginManifest['config']['server']>>): PluginManifest =>
  buildPluginManifest({
    config: { server: { schema: { type: 'object' }, secrets: [], ...server } },
    network: { outboundDomains: [{ setting: 'host' }] },
  });

const feature = (name: string) => ({ name, displayName: { en: 'A feature' }, description: { en: 'What it does.' } });

const topic = (name: string): PluginManifest['topics'][number] => ({
  name,
  displayName: { en: 'A topic' },
  description: { en: 'What it is about.' },
  scope: 'user',
  payloadSchemaVersion: 1,
});

/**
 * Every {@link ManifestErrorCode}, once for each text it has (#1173). The
 * validator's spec proves each row's `params`; the API's spec renders each
 * through the message catalog. A function, so importing this package builds no
 * manifest: the server imports it too.
 */
export const manifestIssueCases = (): readonly ManifestIssueCase[] => [
  {
    code: ManifestErrorCode.BGE_COMPAT_INVALID_RANGE,
    manifest: buildPluginManifest({ bgeCompat: 'not-a-range' }),
    params: { range: 'not-a-range' },
  },
  {
    code: ManifestErrorCode.BGE_COMPAT_UNSATISFIED,
    manifest: buildPluginManifest({ bgeCompat: '>=2.0.0' }),
    params: { range: '>=2.0.0', bgeVersion: '0.3.0' },
  },
  {
    code: ManifestErrorCode.CRON_INVALID,
    manifest: buildPluginManifest({ jobs: { schedules: [{ name: 'weekly', cron: 'every monday' }] } }),
    params: { cron: 'every monday' },
  },
  {
    code: ManifestErrorCode.EVENT_EMIT_DUPLICATE,
    manifest: buildPluginManifest({ events: { emits: ['plugin.acme.demo-sink.sent', 'plugin.acme.demo-sink.sent'] } }),
    params: { name: 'plugin.acme.demo-sink.sent' },
  },
  {
    code: ManifestErrorCode.EVENT_EMIT_NAMESPACE,
    manifest: buildPluginManifest({ events: { emits: ['game.created'] } }),
    params: { name: 'game.created', prefix: 'plugin.acme.demo-sink.' },
  },
  {
    code: ManifestErrorCode.EVENT_NAME_INVALID,
    manifest: buildPluginManifest({ events: { emits: ['Not An Event'] } }),
    params: { name: 'Not An Event' },
  },
  {
    code: ManifestErrorCode.EVENT_SUBSCRIBE_DUPLICATE,
    manifest: buildPluginManifest({ events: { subscribes: ['game.*', 'game.*'] } }),
    params: { name: 'game.*' },
  },
  {
    code: ManifestErrorCode.EXECUTION_MODE_UNSUPPORTED,
    manifest: buildPluginManifest({ executionMode: 'separate-process' }),
    options: { separateProcessCategories: new Set() },
    params: { category: 'feedback-sink' },
  },
  {
    code: ManifestErrorCode.FEATURE_NAME_DUPLICATE,
    manifest: buildPluginManifest({ features: [feature('weekly-digest'), feature('weekly-digest')] }),
    params: { name: 'weekly-digest' },
  },
  {
    code: ManifestErrorCode.FEATURE_REF_UNKNOWN,
    manifest: withChecks([{ slug: 'read:game', required: false, reason: REASON, feature: 'missing-feature' }]),
    params: { name: 'missing-feature' },
  },
  {
    code: ManifestErrorCode.LOCALE_DEFAULT_MISSING,
    manifest: buildPluginManifest({ displayName: { de: 'Demo-Senke' } }),
    params: { locale: 'en' },
  },
  {
    code: ManifestErrorCode.LOCALE_TAG_INVALID,
    manifest: buildPluginManifest({ displayName: { en: 'Demo Sink', not_a_tag: 'Demo' } }),
    params: { locale: 'not_a_tag' },
  },
  {
    code: ManifestErrorCode.OUTBOUND_DOMAIN_DUPLICATE,
    manifest: buildPluginManifest({ network: { outboundDomains: ['api.example.com', 'api.example.com'] } }),
    params: { name: 'api.example.com' },
  },
  {
    code: ManifestErrorCode.OUTBOUND_DOMAIN_INVALID,
    manifest: buildPluginManifest({ network: { outboundDomains: ['https://api.example.com'] } }),
    params: { name: 'https://api.example.com' },
  },
  {
    code: ManifestErrorCode.OUTBOUND_DOMAIN_SETTING_INVALID,
    label: 'the setting is a secret',
    manifest: withHostSetting({ secrets: [{ name: 'host', label: 'A secret', required: false }] }),
    params: { name: 'host', reason: 'secret' },
  },
  {
    code: ManifestErrorCode.OUTBOUND_DOMAIN_SETTING_INVALID,
    label: 'the setting is not declared',
    manifest: withHostSetting({}),
    params: { name: 'host', reason: 'undeclared' },
  },
  {
    code: ManifestErrorCode.OUTBOUND_DOMAIN_SETTING_INVALID,
    label: "the setting can't hold a host",
    manifest: withHostSetting({ schema: { type: 'object', properties: { host: { type: 'string' } } } }),
    params: { name: 'host', reason: 'not-a-host' },
  },
  {
    code: ManifestErrorCode.OWN_TABLE_DUPLICATE,
    manifest: buildPluginManifest({ storage: { ownTables: ['digests', 'digests'] } }),
    params: { name: 'digests' },
  },
  {
    code: ManifestErrorCode.OWN_TABLE_NAME_INVALID,
    manifest: buildPluginManifest({ storage: { ownTables: ['My-Digests'] } }),
    params: { name: 'My-Digests' },
  },
  {
    code: ManifestErrorCode.PERMISSION_CHECK_DUPLICATE,
    manifest: withChecks([
      { slug: 'read:game', required: false, reason: REASON },
      { slug: 'read:game', required: false, reason: REASON },
    ]),
    params: { slug: 'read:game' },
  },
  {
    code: ManifestErrorCode.PERMISSION_CHECK_SHAPE,
    label: 'prefixed',
    manifest: withChecks([{ slug: 'plugin:acme.demo-sink:read', required: false, reason: REASON }]),
    params: { slug: 'plugin:acme.demo-sink:read', reason: 'prefixed' },
  },
  {
    code: ManifestErrorCode.PERMISSION_CHECK_SHAPE,
    label: 'prefixed, with a vertical bar',
    manifest: withChecks([{ slug: 'read:game|write:game', required: false, reason: REASON }]),
    params: { slug: 'read:game|write:game', reason: 'prefixed' },
  },
  {
    code: ManifestErrorCode.PERMISSION_CHECK_SHAPE,
    label: 'malformed',
    manifest: withChecks([{ slug: 'Read Games', required: false, reason: REASON }]),
    params: { slug: 'Read Games', reason: 'malformed' },
  },
  {
    code: ManifestErrorCode.PERMISSION_DECLARE_DUPLICATE,
    manifest: withChecks([], ['manage:digest', 'manage:digest']),
    params: { slug: 'manage:digest' },
  },
  {
    code: ManifestErrorCode.QUEUE_DUPLICATE,
    manifest: buildPluginManifest({
      jobs: { queues: ['plugin.acme.demo-sink.digest', 'plugin.acme.demo-sink.digest'] },
    }),
    params: { name: 'plugin.acme.demo-sink.digest' },
  },
  {
    code: ManifestErrorCode.QUEUE_NAMESPACE,
    manifest: buildPluginManifest({ jobs: { queues: ['digest'] } }),
    params: { name: 'digest', prefix: 'plugin.acme.demo-sink.' },
  },
  {
    code: ManifestErrorCode.QUEUE_NAME_INVALID,
    manifest: buildPluginManifest({ jobs: { queues: ['plugin.acme.demo-sink.My:Queue'] } }),
    params: { name: 'plugin.acme.demo-sink.My:Queue', prefix: 'plugin.acme.demo-sink.' },
  },
  {
    code: ManifestErrorCode.REASON_TRIVIAL,
    label: 'plain',
    manifest: withChecks([{ slug: 'read:game', required: false, reason: 'todo' }]),
    params: { minLength: 12 },
  },
  {
    code: ManifestErrorCode.REASON_TRIVIAL,
    label: 'localized',
    manifest: withChecks([{ slug: 'read:game', required: false, reason: { ...REASON, de: 'todo' } }]),
    params: { minLength: 12, locale: 'de' },
  },
  {
    code: ManifestErrorCode.SCHEDULE_NAME_DUPLICATE,
    manifest: buildPluginManifest({
      jobs: {
        schedules: [
          { name: 'weekly', cron: '0 9 * * 1' },
          { name: 'weekly', cron: '0 9 * * 2' },
        ],
      },
    }),
    params: { name: 'weekly' },
  },
  {
    code: ManifestErrorCode.SCHEDULE_NAME_INVALID,
    manifest: buildPluginManifest({ jobs: { schedules: [{ name: 'Weekly Digest', cron: '0 9 * * 1' }] } }),
    params: { name: 'Weekly Digest' },
  },
  {
    code: ManifestErrorCode.SCHEMA_INVALID,
    label: 'required',
    manifest: without('slug'),
    params: { problem: 'required' },
  },
  {
    code: ManifestErrorCode.SCHEMA_INVALID,
    label: 'type',
    manifest: { ...buildPluginManifest(), slug: 5 },
    params: { problem: 'type', expected: 'string' },
  },
  {
    code: ManifestErrorCode.SCHEMA_INVALID,
    label: 'empty',
    manifest: { ...buildPluginManifest(), bgeCompat: '' },
    params: { problem: 'empty', limit: 1 },
  },
  {
    code: ManifestErrorCode.SCHEMA_INVALID,
    label: 'too_short',
    manifest: { ...buildPluginManifest(), version: '1' },
    params: { problem: 'too_short', limit: 5 },
  },
  {
    code: ManifestErrorCode.SCHEMA_INVALID,
    label: 'too_small',
    manifest: { ...buildPluginManifest(), metadataSchemaVersion: 0 },
    params: { problem: 'too_small', limit: 1 },
  },
  {
    code: ManifestErrorCode.SCHEMA_INVALID,
    label: 'too_large',
    manifest: { ...buildPluginManifest(), metadataSchemaVersion: 2 ** 60 },
    params: { problem: 'too_large', limit: Number.MAX_SAFE_INTEGER },
  },
  {
    code: ManifestErrorCode.SCHEMA_INVALID,
    label: 'format',
    manifest: { ...buildPluginManifest(), slug: 'Not A Slug' },
    params: { problem: 'format' },
  },
  {
    code: ManifestErrorCode.SCHEMA_INVALID,
    label: 'not_allowed',
    manifest: { ...buildPluginManifest(), scope: 'galaxy' },
    params: { problem: 'not_allowed', allowedValues: ['server', 'household'] },
  },
  {
    code: ManifestErrorCode.SCHEMA_INVALID,
    label: 'unknown_fields',
    manifest: { ...buildPluginManifest(), sneaky: true, sly: 1 },
    params: { problem: 'unknown_fields', names: ['sneaky', 'sly'] },
  },
  {
    code: ManifestErrorCode.SCHEMA_INVALID,
    label: 'other',
    manifest: { ...buildPluginManifest(), displayName: 5 },
    params: { problem: 'other' },
  },
  {
    code: ManifestErrorCode.SCOPE_INCOHERENT,
    label: 'household-settings',
    manifest: buildPluginManifest({ config: { household: { required: false, schema: { type: 'object' } } } }),
    params: { reason: 'household-settings' },
  },
  {
    code: ManifestErrorCode.SCOPE_INCOHERENT,
    label: 'user-settings',
    manifest: buildPluginManifest({ config: { user: { required: false, schema: { type: 'object' } } } }),
    params: { reason: 'user-settings' },
  },
  {
    code: ManifestErrorCode.SCOPE_INCOHERENT,
    label: 'household-consent',
    manifest: withChecks([{ slug: 'read:game', required: false, reason: REASON, consentScope: 'household' }]),
    params: { slug: 'read:game', reason: 'household-consent' },
  },
  {
    code: ManifestErrorCode.SECRET_NAME_DUPLICATE,
    manifest: withSecrets(['apiKey', 'apiKey']),
    params: { name: 'apiKey', part: 'server' },
  },
  {
    code: ManifestErrorCode.SECRET_NAME_INVALID,
    manifest: withSecrets(['API key']),
    params: { name: 'API key', part: 'server' },
  },
  {
    code: ManifestErrorCode.SECRET_NAME_RESERVED,
    manifest: withSecrets(['constructor']),
    params: { name: 'constructor', part: 'server' },
  },
  {
    code: ManifestErrorCode.SECRET_NAME_SHADOWS_SETTING,
    manifest: withSecrets(['apiKey'], { type: 'object', properties: { apiKey: { type: 'string' } } }),
    params: { name: 'apiKey', part: 'server' },
  },
  {
    code: ManifestErrorCode.SETTING_NAME_RESERVED,
    manifest: withSecrets([], { type: 'object', properties: { constructor: { type: 'string' } } }),
    params: { name: 'constructor' },
  },
  {
    code: ManifestErrorCode.SLUG_RESERVED,
    manifest: buildPluginManifest({ slug: 'installed.demo-sink' }),
    params: { slug: 'installed.demo-sink', author: 'installed' },
  },
  {
    code: ManifestErrorCode.TOPIC_NAME_DUPLICATE,
    manifest: buildPluginManifest({ topics: [topic('digest.sent'), topic('digest.sent')] }),
    params: { name: 'digest.sent' },
  },
  {
    code: ManifestErrorCode.UPDATE_CHECK_URL_INVALID,
    manifest: buildPluginManifest({ updateCheck: { url: 'http://updates.example.com' } }),
    params: {},
  },
  {
    code: ManifestErrorCode.VERSION_INVALID,
    manifest: buildPluginManifest({ version: 'one.two' }),
    params: { version: 'one.two' },
  },
  {
    code: ManifestErrorCode.VERSION_NOT_CANONICAL,
    label: 'rewritten',
    manifest: buildPluginManifest({ version: 'v1.2.0' }),
    params: { version: 'v1.2.0', canonical: '1.2.0', reason: 'rewritten' },
  },
  {
    code: ManifestErrorCode.VERSION_NOT_CANONICAL,
    label: 'build-metadata',
    manifest: buildPluginManifest({ version: '1.2.0+42' }),
    params: { version: '1.2.0+42', canonical: '1.2.0', reason: 'build-metadata', suggestion: '1.2.1-dev.1' },
  },
  {
    code: ManifestErrorCode.VERSION_NOT_CANONICAL,
    label: 'build-metadata, with no version to suggest',
    manifest: buildPluginManifest({ version: `1.2.${Number.MAX_SAFE_INTEGER}+42` }),
    params: {
      version: `1.2.${Number.MAX_SAFE_INTEGER}+42`,
      canonical: `1.2.${Number.MAX_SAFE_INTEGER}`,
      reason: 'build-metadata',
    },
  },
];

const requiringGame = (version: string): PluginManifest =>
  buildPluginManifest({
    scope: 'household',
    version,
    permissions: {
      declares: [],
      checks: [{ slug: 'read:game', required: true, reason: REASON, consentScope: 'household' }],
    },
  });

const requiringNothing = (): PluginManifest =>
  buildPluginManifest({ scope: 'household', permissions: { declares: [], checks: [] } });

/** Every {@link ManifestWarningCode}, once for each text it has; a function for the same reason (#1173). */
export const manifestWarningCases = (): readonly ManifestWarningCase[] => [
  {
    code: ManifestWarningCode.IN_PROCESS_REQUESTED,
    manifest: buildPluginManifest(),
    options: { separateProcessCategories: new Set(['feedback-sink']) },
    params: {},
  },
  {
    code: ManifestWarningCode.REQUIRED_UNIT_SCOPE_PERMISSION,
    manifest: requiringGame('1.2.0'),
    params: { slug: 'read:game', consentScope: 'household' },
  },
  {
    code: ManifestWarningCode.REQUIRED_UNIT_SCOPE_PERMISSION_INTRODUCED,
    label: 'minor',
    manifest: requiringGame('1.3.0'),
    params: { slug: 'read:game', consentScope: 'household', majorBumped: false },
    previous: requiringNothing(),
  },
  {
    code: ManifestWarningCode.REQUIRED_UNIT_SCOPE_PERMISSION_INTRODUCED,
    label: 'major',
    manifest: requiringGame('2.0.0'),
    params: { slug: 'read:game', consentScope: 'household', majorBumped: true },
    previous: requiringNothing(),
  },
];

/** The issues of the row's own code that its manifest raises; none when it passes. */
export const issuesRaisedBy = (row: ManifestIssueCase): readonly ManifestIssue[] => {
  try {
    validatePluginManifest(row.manifest, { ...OPTIONS, ...row.options });

    return [];
  } catch (error) {
    if (error instanceof PluginManifestValidationError) {
      return error.issues.filter((issue) => issue.code === row.code);
    }

    throw error;
  }
};

/** The warnings of the row's own code that its manifest raises. */
export const warningsRaisedBy = (row: ManifestWarningCase): readonly ManifestWarning[] => {
  const options = { ...OPTIONS, ...row.options };
  const validated = validatePluginManifest(row.manifest, options);
  const compared =
    row.previous === undefined
      ? []
      : compareUnitConsentRequirements(validatePluginManifest(row.previous, options), validated);

  return [...validated.warnings, ...compared].filter((warning) => warning.code === row.code);
};
