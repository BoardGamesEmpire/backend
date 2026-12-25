import { inc, prerelease, satisfies, valid, validRange } from 'semver';
import type { PluginCategoryValue, PluginSettingsPart } from './constants.js';
import {
  CRON_FIELD_PATTERN,
  DEFAULT_MIN_REASON_LENGTH,
  EVENT_NAME_PATTERN,
  IDENTIFIER_PATTERN,
  isRequiredAtUnitConsentScope,
  LOW_EFFORT_REASON_PATTERN,
  OWN_TABLE_SUFFIX_PATTERN,
  PLUGIN_SECRET_NAME_PATTERN,
  PLUGIN_SETTINGS_PARTS,
  pluginEmitPrefix,
  pluginQueuePrefix,
  pluginTablePrefix,
  RESERVED_PLUGIN_SLUGS,
} from './constants.js';
import type { DiagnosticParams, ManifestIssue, ManifestWarning } from './errors.js';
import { ManifestErrorCode, ManifestWarningCode, PluginManifestValidationError } from './errors.js';
import { isPlainJsonObject } from './is-plain-json-object.js';
import type { LocalizedString } from './localized-string.js';
import { canonicalizeLocale, isWellFormedBcp47 } from './localized-string.js';
import { pluginManifestSchema } from './manifest.schema.js';
import type {
  DeclaredPluginPermission,
  NormalizedPermissionRequest,
  PluginManifest,
  PluginManifestValidationResult,
  PluginSettingsPartBase,
} from './manifest.types.js';
import { outboundSettingFormatOf, parseOutboundDomain } from './outbound-domains.js';
import { expandPluginPermissionSlug, PLUGIN_PERMISSION_DELIMITER } from './plugin-permission-slug.js';
import { schemaIssueParams } from './schema-issue.js';
import { isCanonicalVersion } from './version-order.js';

export interface ManifestValidationOptions {
  /**
   * The running BGE version (build-time injected, #59) that `bgeCompat` must satisfy.
   */
  readonly bgeVersion: string;

  /**
   * Server's configured default locale — every localized map must contain it.
   */
  readonly defaultLocale: string;

  /**
   * When false, the bgeCompat SATISFACTION check is skipped (the range's
   * shape is still validated). Consent-time re-validation uses this
   * (`revalidateStoredManifest` in the plugin runtime): whether the plugin
   * can LOAD under the current BGE is irrelevant to recording a decision
   * about it, and a BGE upgrade
   * past a plugin's declared range must not make its grants undecidable —
   * not even a denial could be recorded otherwise. Default true.
   */
  readonly enforceBgeCompat?: boolean;

  /**
   * Minimum trimmed length for permission `reason` values.
   */
  readonly minReasonLength?: number;

  /**
   * The categories whose plugins can run in a separate process, in the
   * manifest's vocabulary (#197). Install and update staging pass it, so a
   * `separate-process` request in any other category is refused with the
   * manifest's other issues (#579), and an `in-process` request in one of
   * these categories gets a warning. When absent, as for the author CLI and
   * the loader's re-validation, neither check runs: the server decides the
   * execution mode, and the manifest only asks.
   */
  readonly separateProcessCategories?: ReadonlySet<PluginCategoryValue>;
}

// Core permission slug shape, matched against the seeded `Permission.slug`
// vocabulary (libs/database/src/lib/seeds/roles-permissions.seed.ts): a verb segment plus
// one or more colon-delimited segments, each lowercase and allowing interior
// `_`/`-` (e.g. `read:public_content`, `update:event_occurrence:confirm`).
// Existence in the Permission table is a Phase C install-pipeline check; this
// only gates the SHAPE. Check routing runs first: a check slug present in
// `declares` (bare form) is an OWN check and never reaches this pattern.
const CORE_PERMISSION_SLUG_PATTERN = /^[a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)+$/;

// The retired Phase A convention had authors hand-write `plugin:<slug>:`
// prefixes; a manifest still carrying that shape gets a migration-guidance
// rejection rather than a silent misroute into the core partition (which
// `plugin:demo:x` would otherwise pattern-match).
const LEGACY_PLUGIN_NAMESPACE_PATTERN = /^plugin:/;

/**
 * Structural (zod) paths rendered in the same bracket notation the semantic
 * pass emits (`permissions.checks[0].slug`, not `permissions.checks.0.slug`)
 * so CLI/UI consumers can highlight fields with one parser.
 */
const formatIssuePath = (segments: ReadonlyArray<PropertyKey>): string => {
  const path = segments.reduce<string>((accumulated, segment) => {
    if (typeof segment === 'number') {
      return `${accumulated}[${segment}]`;
    }

    return accumulated === '' ? String(segment) : `${accumulated}.${String(segment)}`;
  }, '');

  return path === '' ? '<root>' : path;
};

/**
 * The names Nest's ValidationPipe removes from every request body, so no
 * request could set a secret named one (#581).
 */
const RESERVED_SECRET_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** The settings parts a manifest declares, in a fixed order, so issues list the same way every time (#581). */
const declaredSettingsParts = (
  manifest: PluginManifest,
): readonly { readonly part: PluginSettingsPart; readonly settings: PluginSettingsPartBase }[] =>
  PLUGIN_SETTINGS_PARTS.flatMap((part) => {
    const settings = manifest.config[part];

    return settings === undefined ? [] : [{ part, settings }];
  });

/**
 * Whether a part's schema names `name` as one of its own properties. A
 * secret by that name would leave a plugin two values under one key, one in
 * the document and one in the secret store (#581). Only the top-level
 * `properties` keyword is read: the schema is opaque here, and the document's
 * top-level keys are what a plugin reads beside its secrets.
 */
const schemaHasProperty = (schema: Record<string, unknown>, name: string): boolean => {
  const properties = schema['properties'];

  return isPlainJsonObject(properties) && Object.hasOwn(properties, name);
};

type OutboundSettingProblem = 'not-a-host' | 'secret' | 'undeclared';

/** Why a host can't come from the server setting `name`, or null when it can (#1293). */
const outboundSettingProblem = (manifest: PluginManifest, name: string): OutboundSettingProblem | null => {
  const { server } = manifest.config;

  if (server?.secrets.some((secret) => secret.name === name)) {
    return 'secret';
  }

  if (server === undefined || !schemaHasProperty(server.schema, name)) {
    return 'undeclared';
  }

  return outboundSettingFormatOf(manifest, name) === null ? 'not-a-host' : null;
};

const OUTBOUND_SETTING_PROBLEM_TEXT: Readonly<Record<OutboundSettingProblem, (name: string) => string>> = {
  'not-a-host': (name) => `The server setting '${name}' must be a string with the format 'uri' or 'hostname'`,
  secret: (name) => `'${name}' is a secret; a host must come from a property of the server settings schema`,
  undeclared: (name) => `'${name}' is not a property of the server settings schema`,
};

interface LocalizedField {
  readonly path: string;
  readonly value: LocalizedString;
}

const collectLocalizedFields = (manifest: PluginManifest): readonly LocalizedField[] => {
  const fields: LocalizedField[] = [
    { path: 'displayName', value: manifest.displayName },
    { path: 'description', value: manifest.description },
  ];

  manifest.features.forEach((feature, index) => {
    fields.push({ path: `features[${index}].displayName`, value: feature.displayName });
    fields.push({ path: `features[${index}].description`, value: feature.description });
  });

  manifest.permissions.checks.forEach((check, index) => {
    fields.push({ path: `permissions.checks[${index}].reason`, value: check.reason });
  });

  manifest.topics.forEach((topic, index) => {
    fields.push({ path: `topics[${index}].displayName`, value: topic.displayName });
    fields.push({ path: `topics[${index}].description`, value: topic.description });
  });

  for (const { part, settings } of declaredSettingsParts(manifest)) {
    settings.secrets.forEach((secret, index) => {
      const path = `config.${part}.secrets[${index}]`;
      fields.push({ path: `${path}.label`, value: secret.label });

      if (secret.description !== undefined) {
        fields.push({ path: `${path}.description`, value: secret.description });
      }
    });
  }

  return fields;
};

const eachDuplicate = (values: readonly string[], onDuplicate: (value: string, index: number) => void): void => {
  const seen = new Set<string>();

  values.forEach((value, index) => {
    if (seen.has(value)) {
      onDuplicate(value, index);
    }

    seen.add(value);
  });
};

const isTrivialReason = (text: string, minLength: number): boolean => {
  const trimmed = text.trim();

  return trimmed.length < minLength || LOW_EFFORT_REASON_PATTERN.test(trimmed);
};

/**
 * The prerelease bump to suggest in place of build metadata. It must rank
 * above the version the author rebuilt, or the update check never offers it
 * (#318): '1.2.0' suggests '1.2.1-dev.1', not '1.2.0-dev.1', which ranks
 * below 1.2.0; '1.2.0-beta.1' suggests '1.2.0-beta.2'.
 *
 * `inc` can step a patch past Number.MAX_SAFE_INTEGER into a version `valid`
 * refuses, so a suggestion that isn't itself canonical gives null and the
 * hint names no example.
 */
const nextPrereleaseOf = (canonicalVersion: string): string | null => {
  const next =
    prerelease(canonicalVersion) === null
      ? inc(canonicalVersion, 'prepatch', 'dev', '1')
      : inc(canonicalVersion, 'prerelease');

  return next !== null && isCanonicalVersion(next) ? next : null;
};

const buildMetadataHintFor = (suggestion: string | null): string => {
  const example = suggestion === null ? '' : `, such as '${suggestion}'`;

  return `: build metadata doesn't tell versions apart, so bump a prerelease instead${example}`;
};

/**
 * Full manifest validation: structural (zod) pass mapped to `SCHEMA_INVALID`
 * issues, then the semantic second pass covering #59 install-validation
 * steps 2–9 plus the Phase A audit rules (scope coherence, slug
 * reservation). Collect-all by design — every issue in one throw.
 *
 * Deliberately NOT here (they need the database or the tarball and belong to
 * the install pipeline, Phase C / #84): `declares[]` collision against the
 * `Permission` table, existence of external `checks[].slug` entries
 * (surfaced via `externalPermissionChecks`), admin denial of required
 * permissions (#60), installer authority, static analysis, the advisory check.
 */
export const validatePluginManifest = (
  input: unknown,
  options: ManifestValidationOptions,
): PluginManifestValidationResult => {
  const parsed = pluginManifestSchema.safeParse(input);

  if (!parsed.success) {
    throw new PluginManifestValidationError(
      parsed.error.issues.map((issue): ManifestIssue => ({
        code: ManifestErrorCode.SCHEMA_INVALID,
        path: formatIssuePath(issue.path),
        message: issue.message,
        params: schemaIssueParams(issue, input),
      })),
    );
  }

  if (valid(options.bgeVersion) === null) {
    throw new RangeError(
      `ManifestValidationOptions.bgeVersion '${options.bgeVersion}' is not a valid semver version — server/build misconfiguration, not a manifest issue`,
    );
  }

  if (!isWellFormedBcp47(options.defaultLocale)) {
    throw new RangeError(
      `ManifestValidationOptions.defaultLocale '${options.defaultLocale}' is not a well-formed BCP 47 tag — server misconfiguration, not a manifest issue`,
    );
  }

  const manifest = parsed.data;
  const issues: ManifestIssue[] = [];
  const warnings: ManifestWarning[] = [];
  const minReasonLength = options.minReasonLength ?? DEFAULT_MIN_REASON_LENGTH;
  const push = (code: ManifestErrorCode, path: string, message: string, params: DiagnosticParams): void => {
    issues.push({ code, path, message, params });
  };

  // ── version / bgeCompat ────────────────────────────────────────────
  const canonicalVersion = valid(manifest.version);

  if (canonicalVersion === null) {
    push(ManifestErrorCode.VERSION_INVALID, 'version', `'${manifest.version}' is not a valid semver version`, {
      version: manifest.version,
    });
  } else if (!isCanonicalVersion(manifest.version)) {
    // Writing the version in the form semver prints makes string equality
    // semver equality, which the update path's `===` checks rely on (#318).
    const hasBuildMetadata = manifest.version.includes('+');
    const suggestion = hasBuildMetadata ? nextPrereleaseOf(canonicalVersion) : null;
    const buildMetadataHint = hasBuildMetadata ? buildMetadataHintFor(suggestion) : '';

    push(
      ManifestErrorCode.VERSION_NOT_CANONICAL,
      'version',
      `'${manifest.version}' must be written as '${canonicalVersion}'${buildMetadataHint}`,
      {
        version: manifest.version,
        canonical: canonicalVersion,
        reason: hasBuildMetadata ? 'build-metadata' : 'rewritten',
        ...(suggestion === null ? {} : { suggestion }),
      },
    );
  }

  if (validRange(manifest.bgeCompat) === null) {
    push(
      ManifestErrorCode.BGE_COMPAT_INVALID_RANGE,
      'bgeCompat',
      `'${manifest.bgeCompat}' is not a valid semver range`,
      { range: manifest.bgeCompat },
    );
  } else if (
    (options.enforceBgeCompat ?? true) &&
    !satisfies(options.bgeVersion, manifest.bgeCompat, { includePrerelease: true })
  ) {
    push(
      ManifestErrorCode.BGE_COMPAT_UNSATISFIED,
      'bgeCompat',
      `BGE ${options.bgeVersion} does not satisfy required range '${manifest.bgeCompat}'`,
      { range: manifest.bgeCompat, bgeVersion: options.bgeVersion },
    );
  }

  // ── slug reservation ─────────────────────────────────
  if (RESERVED_PLUGIN_SLUGS.has(manifest.slug)) {
    push(
      ManifestErrorCode.SLUG_RESERVED,
      'slug',
      `'${manifest.slug}' is reserved: 'plugin.${manifest.slug}.*' emit namespaces would be ambiguous against the 'plugin.*' lifecycle routing keys for wildcard listeners`,
      { slug: manifest.slug },
    );
  }

  // ── scope coherence ────────────────────────────────────────
  // Per-check consentScope coherence lives in the checks loop below. Topics
  // are deliberately EXEMPT: topic subscription is a per-user opt-in at the
  // topic runtime (#196), never a PluginGrant, so a household/user-scoped
  // topic on a server-scope plugin has no missing consent surface.
  if (manifest.scope === 'server' && manifest.config.household !== undefined) {
    push(
      ManifestErrorCode.SCOPE_INCOHERENT,
      'config.household',
      'A server-scope plugin has no household switch-on, so no household could hold household settings',
      { reason: 'household-settings' },
    );
  }

  // A user switches a plugin on by accepting its user-scope requests, so a
  // plugin that makes none has no user to hold user settings (#1150, #581).
  if (
    manifest.config.user !== undefined &&
    !manifest.permissions.checks.some((check) => (check.consentScope ?? 'server') === 'user')
  ) {
    push(
      ManifestErrorCode.SCOPE_INCOHERENT,
      'config.user',
      'No permission is requested at user scope, so no user can switch the plugin on to hold user settings',
      { reason: 'user-settings' },
    );
  }

  // ── execution mode (#197) ──────────────────────────────────────────
  // The manifest's `executionMode` is the author's request; the server
  // decides. A request it can't honour is refused here, with the manifest's
  // other issues, rather than accepted and quietly ignored (#579).
  const { separateProcessCategories } = options;

  if (separateProcessCategories !== undefined) {
    const canRunApart = separateProcessCategories.has(manifest.category);

    if (manifest.executionMode === 'separate-process' && !canRunApart) {
      push(
        ManifestErrorCode.EXECUTION_MODE_UNSUPPORTED,
        'executionMode',
        `This plugin asks to run in its own process, and plugins of the '${manifest.category}' category can't run that way yet.`,
        { category: manifest.category },
      );
    }

    if (manifest.executionMode === 'in-process' && canRunApart) {
      warnings.push({
        code: ManifestWarningCode.IN_PROCESS_REQUESTED,
        path: 'executionMode',
        params: {},
        message:
          "The plugin's author asks to run it inside the server. It runs in its own process unless a server admin chooses otherwise.",
      });
    }
  }

  // ── settings parts: secret names (#581) ───────────────────────────
  // A name is unique within its part only: each part's secrets belong to a
  // different kind of consent unit, so the same name in two parts never meets.
  for (const { part, settings } of declaredSettingsParts(manifest)) {
    // The same three names, for the same reason, as a property of the
    // settings document: no request could set one, so a `required` one could
    // never be satisfied (#581). Only the top-level `properties` are read,
    // as for a secret's shadowing below. A nested property of that name is
    // equally unreachable (Nest strips them at every depth) but the schema is
    // opaque past its top level, so it is not judged here.
    for (const name of RESERVED_SECRET_NAMES) {
      if (schemaHasProperty(settings.schema, name)) {
        push(
          ManifestErrorCode.SETTING_NAME_RESERVED,
          `config.${part}.schema.properties.${name}`,
          `'${name}' is a reserved name: the server removes 'constructor', '__proto__' and 'prototype' from ` +
            'every request, so a setting by that name could never be set; choose another name',
          { name },
        );
      }
    }

    settings.secrets.forEach((secret, index) => {
      const path = `config.${part}.secrets[${index}].name`;

      if (!PLUGIN_SECRET_NAME_PATTERN.test(secret.name)) {
        push(
          ManifestErrorCode.SECRET_NAME_INVALID,
          path,
          `'${secret.name}' must be camelCase: a lowercase letter, then letters and digits`,
          { name: secret.name, part },
        );
      }

      // Nest's ValidationPipe strips `constructor`, `__proto__` and `prototype`
      // from every request body, so a secret with one of those names could
      // never be set. Names an object inherits stay reserved too, so a secret
      // name can't shadow an object member (#581).
      if (RESERVED_SECRET_NAMES.has(secret.name) || secret.name in Object.prototype) {
        push(
          ManifestErrorCode.SECRET_NAME_RESERVED,
          path,
          `'${secret.name}' is a reserved name: the server removes 'constructor', '__proto__' and 'prototype' from ` +
            'every request, and a name every JavaScript object already has could shadow one of its members; ' +
            'choose another name',
          { name: secret.name, part },
        );
      }

      if (schemaHasProperty(settings.schema, secret.name)) {
        push(
          ManifestErrorCode.SECRET_NAME_SHADOWS_SETTING,
          path,
          `'${secret.name}' is also a property of the ${part} settings schema; a value belongs in one or the other`,
          { name: secret.name, part },
        );
      }
    });

    eachDuplicate(
      settings.secrets.map((secret) => secret.name),
      (name, index) => {
        push(
          ManifestErrorCode.SECRET_NAME_DUPLICATE,
          `config.${part}.secrets[${index}].name`,
          `Secret '${name}' is declared more than once in the ${part} settings`,
          { name, part },
        );
      },
    );
  }

  const canonicalDefaultLocale = canonicalizeLocale(options.defaultLocale);
  // ── localization (issue "Localization rules") ─────────────────────────
  for (const field of collectLocalizedFields(manifest)) {
    if (typeof field.value === 'string') {
      continue;
    }

    const tags = Object.keys(field.value);

    for (const tag of tags) {
      if (!isWellFormedBcp47(tag)) {
        push(ManifestErrorCode.LOCALE_TAG_INVALID, `${field.path}.${tag}`, `'${tag}' is not a well-formed BCP 47 tag`, {
          locale: tag,
        });
      }
    }

    const containsDefault = tags.some(
      (tag) => isWellFormedBcp47(tag) && canonicalizeLocale(tag) === canonicalDefaultLocale,
    );

    if (!containsDefault) {
      push(
        ManifestErrorCode.LOCALE_DEFAULT_MISSING,
        field.path,
        `Localized map must include the configured default locale '${options.defaultLocale}'`,
        { locale: options.defaultLocale },
      );
    }
  }

  // ── permissions.declares (#59 step 3) ───────────────────────────────
  // Bare-slug shape is STRUCTURAL (zod pattern → published JSON Schema);
  // only duplication remains semantic. Expansion to the canonical
  // `plugin|<slug>|<bare>` envelope happens here, in the one shared helper.
  eachDuplicate(manifest.permissions.declares, (slug, index) => {
    push(
      ManifestErrorCode.PERMISSION_DECLARE_DUPLICATE,
      `permissions.declares[${index}]`,
      `'${slug}' declared more than once`,
      { slug },
    );
  });

  const declaredPermissions: DeclaredPluginPermission[] = manifest.permissions.declares.map((bareSlug) => ({
    bareSlug,
    canonicalSlug: expandPluginPermissionSlug(manifest.slug, bareSlug),
  }));

  // ── permissions.checks ──────────────────────────────────────────
  const declared = new Set(manifest.permissions.declares);
  const featureNames = new Set(manifest.features.map((feature) => feature.name));
  const externalPermissionChecks: string[] = [];
  const permissionChecks: NormalizedPermissionRequest[] = [];

  manifest.permissions.checks.forEach((check, index) => {
    const path = `permissions.checks[${index}]`;
    const consentScope = check.consentScope ?? 'server';

    // Check routing: membership in `declares` is authoritative — a declared
    // bare slug SHADOWS an identically named core slug for this manifest
    // (the plugin controls its own catalog; needing both means renaming the
    // declared one). A bare-shaped check absent from `declares` routes to
    // the core partition; if the author simply forgot to declare it, the
    // install-time existence check (C2) fails loudly with a
    // did-you-mean-to-declare hint.
    if (declared.has(check.slug)) {
      permissionChecks.push({
        ...check,
        consentScope,
        origin: 'plugin',
        canonicalSlug: expandPluginPermissionSlug(manifest.slug, check.slug),
      });
    } else if (check.slug.includes(PLUGIN_PERMISSION_DELIMITER) || LEGACY_PLUGIN_NAMESPACE_PATTERN.test(check.slug)) {
      push(
        ManifestErrorCode.PERMISSION_CHECK_SHAPE,
        `${path}.slug`,
        `'${check.slug}' — write bare '<action>:<subject>' slugs; the 'plugin|' envelope is generated at activation and the Phase A 'plugin:' prefix convention is retired. Cross-plugin permission checks are not expressible.`,
        { slug: check.slug, reason: 'prefixed' },
      );
    } else if (!CORE_PERMISSION_SLUG_PATTERN.test(check.slug)) {
      push(
        ManifestErrorCode.PERMISSION_CHECK_SHAPE,
        `${path}.slug`,
        `'${check.slug}' is neither a declared bare slug nor shaped like a core permission slug (e.g. 'read:game')`,
        { slug: check.slug, reason: 'malformed' },
      );
    } else {
      externalPermissionChecks.push(check.slug);
      permissionChecks.push({ ...check, consentScope, origin: 'core', canonicalSlug: check.slug });
    }

    // Narrowed by #225: 'household' consent on a server-scope plugin still
    // has no HouseholdPlugin surface to collect it; 'user' consent is
    // permitted at ANY plugin scope, because UserPlugin is the per-user
    // enable surface the original rule assumed did not exist.
    if (manifest.scope === 'server' && consentScope === 'household') {
      push(
        ManifestErrorCode.SCOPE_INCOHERENT,
        `${path}.consentScope`,
        `'${check.slug}' requests household-scope consent, but a server-scope plugin has no HouseholdPlugin enable surface to collect it`,
        { slug: check.slug, reason: 'household-consent' },
      );
    }

    if (check.feature !== undefined && !featureNames.has(check.feature)) {
      push(
        ManifestErrorCode.FEATURE_REF_UNKNOWN,
        `${path}.feature`,
        `'${check.feature}' does not match any features[].name`,
        { name: check.feature },
      );
    }

    if (typeof check.reason === 'string') {
      if (isTrivialReason(check.reason, minReasonLength)) {
        push(
          ManifestErrorCode.REASON_TRIVIAL,
          `${path}.reason`,
          `Reason must be a meaningful explanation (min ${minReasonLength} chars)`,
          { minLength: minReasonLength },
        );
      }
    } else {
      for (const [tag, text] of Object.entries(check.reason)) {
        if (isTrivialReason(text, minReasonLength)) {
          push(
            ManifestErrorCode.REASON_TRIVIAL,
            `${path}.reason.${tag}`,
            `Reason for locale '${tag}' must be a meaningful explanation (min ${minReasonLength} chars)`,
            { minLength: minReasonLength, locale: tag },
          );
        }
      }
    }

    if (isRequiredAtUnitConsentScope(check.required, consentScope)) {
      warnings.push({
        code: ManifestWarningCode.REQUIRED_UNIT_SCOPE_PERMISSION,
        path,
        params: { slug: check.slug, consentScope },
        message:
          `'${check.slug}' is required at '${consentScope}' consent scope: introducing it, or making it required, is an escalation ` +
          'that sends each household or user that has not consented to review pending, so it belongs in a major release (#59)',
      });
    }
  });

  eachDuplicate(
    manifest.permissions.checks.map((check) => check.slug),
    (slug, index) => {
      push(
        ManifestErrorCode.PERMISSION_CHECK_DUPLICATE,
        `permissions.checks[${index}].slug`,
        `'${slug}' requested more than once`,
        { slug },
      );
    },
  );

  // ── features ──────────────────────────────────────────────────────
  eachDuplicate(
    manifest.features.map((feature) => feature.name),
    (name, index) => {
      push(
        ManifestErrorCode.FEATURE_NAME_DUPLICATE,
        `features[${index}].name`,
        `Feature name '${name}' is duplicated`,
        { name },
      );
    },
  );

  // ── network.outboundDomains (#59 step 6) ──────────────────────────────
  manifest.network.outboundDomains.forEach((entry, index) => {
    if (typeof entry === 'string') {
      if (parseOutboundDomain(entry) === null) {
        push(
          ManifestErrorCode.OUTBOUND_DOMAIN_INVALID,
          `network.outboundDomains[${index}]`,
          `'${entry}' is not a bare lowercase FQDN with an optional port (no scheme, path, wildcard, or IP literal)`,
          { name: entry },
        );
      }

      return;
    }

    const problem = outboundSettingProblem(manifest, entry.setting);

    if (problem !== null) {
      push(
        ManifestErrorCode.OUTBOUND_DOMAIN_SETTING_INVALID,
        `network.outboundDomains[${index}].setting`,
        OUTBOUND_SETTING_PROBLEM_TEXT[problem](entry.setting),
        { name: entry.setting, reason: problem },
      );
    }
  });

  // One pass over the whole list, so each index is the manifest's own. The key
  // carries the entry's kind: a fixed host and a setting can share a name.
  eachDuplicate(
    manifest.network.outboundDomains.map((entry) =>
      typeof entry === 'string' ? `host ${entry}` : `setting ${entry.setting}`,
    ),
    (_key, index) => {
      const entry = manifest.network.outboundDomains[index];
      const name = typeof entry === 'object' ? entry.setting : entry;

      push(
        ManifestErrorCode.OUTBOUND_DOMAIN_DUPLICATE,
        `network.outboundDomains[${index}]`,
        `'${name}' listed more than once`,
        { name },
      );
    },
  );

  // ── topics (#196 manifest surface) ──────────────────────────────────
  eachDuplicate(
    manifest.topics.map((topic) => topic.name),
    (name, index) => {
      push(
        ManifestErrorCode.TOPIC_NAME_DUPLICATE,
        `topics[${index}].name`,
        `Topic '${name}' is declared more than once`,
        { name },
      );
    },
  );

  // ── events ───────────────────────────────────────────────────────
  const emitPrefix = pluginEmitPrefix(manifest.slug);

  eachDuplicate(manifest.events.subscribes, (pattern, index) => {
    push(
      ManifestErrorCode.EVENT_SUBSCRIBE_DUPLICATE,
      `events.subscribes[${index}]`,
      `'${pattern}' listed more than once`,
      { name: pattern },
    );
  });

  eachDuplicate(manifest.events.emits, (eventName, index) => {
    push(ManifestErrorCode.EVENT_EMIT_DUPLICATE, `events.emits[${index}]`, `'${eventName}' listed more than once`, {
      name: eventName,
    });
  });

  manifest.events.emits.forEach((eventName, index) => {
    if (!EVENT_NAME_PATTERN.test(eventName)) {
      push(
        ManifestErrorCode.EVENT_NAME_INVALID,
        `events.emits[${index}]`,
        `'${eventName}' is not a valid dotted event name`,
        { name: eventName },
      );
    } else if (!eventName.startsWith(emitPrefix)) {
      push(
        ManifestErrorCode.EVENT_EMIT_NAMESPACE,
        `events.emits[${index}]`,
        `Emitted events must be namespaced under '${emitPrefix}'`,
        { name: eventName, prefix: emitPrefix },
      );
    }
  });

  // ── jobs ─────────────────────────────────────────────────────────
  const queuePrefix = pluginQueuePrefix(manifest.slug);

  manifest.jobs.queues.forEach((queue, index) => {
    if (!queue.startsWith(queuePrefix) || queue.length === queuePrefix.length) {
      push(
        ManifestErrorCode.QUEUE_NAMESPACE,
        `jobs.queues[${index}]`,
        `Queue names must be namespaced under '${queuePrefix}'`,
        { name: queue, prefix: queuePrefix },
      );
    } else if (!IDENTIFIER_PATTERN.test(queue.slice(queuePrefix.length))) {
      // Kebab-case keeps out `:`, which BullMQ refuses in a queue name, and
      // braces, which would move the hash tag the wiring adds (#462).
      push(
        ManifestErrorCode.QUEUE_NAME_INVALID,
        `jobs.queues[${index}]`,
        `'${queue}' must be '${queuePrefix}' followed by a kebab-case name`,
        { name: queue, prefix: queuePrefix },
      );
    }
  });

  eachDuplicate(manifest.jobs.queues, (queue, index) => {
    push(ManifestErrorCode.QUEUE_DUPLICATE, `jobs.queues[${index}]`, `'${queue}' listed more than once`, {
      name: queue,
    });
  });

  manifest.jobs.schedules.forEach((schedule, index) => {
    if (!IDENTIFIER_PATTERN.test(schedule.name)) {
      push(
        ManifestErrorCode.SCHEDULE_NAME_INVALID,
        `jobs.schedules[${index}].name`,
        `'${schedule.name}' must be kebab-case`,
        { name: schedule.name },
      );
    }

    const fields = schedule.cron.trim().split(/\s+/);

    if (fields.length < 5 || fields.length > 6 || !fields.every((field) => CRON_FIELD_PATTERN.test(field))) {
      push(
        ManifestErrorCode.CRON_INVALID,
        `jobs.schedules[${index}].cron`,
        `'${schedule.cron}' is not a 5–6 field cron expression (full parse happens at schedule registration)`,
        { cron: schedule.cron },
      );
    }
  });

  eachDuplicate(
    manifest.jobs.schedules.map((schedule) => schedule.name),
    (name, index) => {
      push(
        ManifestErrorCode.SCHEDULE_NAME_DUPLICATE,
        `jobs.schedules[${index}].name`,
        `Schedule '${name}' is duplicated`,
        { name },
      );
    },
  );

  // ── storage (declaration-only at MVP, but shape-enforced now) ─────────
  const tablePrefix = pluginTablePrefix(manifest.slug);

  manifest.storage.ownTables.forEach((table, index) => {
    const suffix = table.startsWith(tablePrefix) ? table.slice(tablePrefix.length) : null;

    if (suffix === null || !OWN_TABLE_SUFFIX_PATTERN.test(suffix)) {
      push(
        ManifestErrorCode.OWN_TABLE_PREFIX,
        `storage.ownTables[${index}]`,
        `'${table}' must be snake_case and prefixed with '${tablePrefix}'`,
        { name: table, prefix: tablePrefix },
      );
    }
  });

  eachDuplicate(manifest.storage.ownTables, (table, index) => {
    push(ManifestErrorCode.OWN_TABLE_DUPLICATE, `storage.ownTables[${index}]`, `'${table}' listed more than once`, {
      name: table,
    });
  });

  // ── updateCheck (#84 opt-in polling) ─────────────────────────────────
  if (manifest.updateCheck !== undefined) {
    const parsedUrl = URL.parse(manifest.updateCheck.url);

    if (parsedUrl === null || parsedUrl.protocol !== 'https:') {
      push(
        ManifestErrorCode.UPDATE_CHECK_URL_INVALID,
        'updateCheck.url',
        'Update check URL must be a valid https:// URL',
        {},
      );
    }
  }

  if (issues.length > 0) {
    throw new PluginManifestValidationError(issues);
  }

  return { manifest, permissionChecks, declaredPermissions, externalPermissionChecks, warnings };
};
