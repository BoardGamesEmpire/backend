import { ManifestErrorCode, ManifestWarningCode, PluginManifestValidationError } from './errors.js';
import type { ManifestValidationOptions } from './manifest-validator.js';
import { validatePluginManifest } from './manifest-validator.js';
import type { PluginManifest, PluginSecretDeclaration, PluginUnitSettings } from './manifest.types.js';
import type { PluginManifestOverrides } from './testing/manifest-fixture.js';
import { buildPluginManifest } from './testing/manifest-fixture.js';

const options: ManifestValidationOptions = { bgeVersion: '0.3.0', defaultLocale: 'en' };

const expectRejection = (
  input: unknown,
  code: ManifestErrorCode,
  opts: ManifestValidationOptions = options,
): PluginManifestValidationError => {
  try {
    validatePluginManifest(input, opts);
  } catch (error) {
    expect(error).toBeInstanceOf(PluginManifestValidationError);
    const validationError = error as PluginManifestValidationError;
    expect(validationError.has(code)).toBe(true);

    return validationError;
  }

  throw new Error(`Expected validation to reject with ${code}`);
};

const manifest = (overrides: PluginManifestOverrides = {}): PluginManifest => buildPluginManifest(overrides);

/** A household or user settings part under a permissive schema, holding no secrets unless given some (#581). */
const settingsPart = (
  part: Partial<PluginUnitSettings> & Pick<PluginUnitSettings, 'required'>,
): PluginUnitSettings => ({
  schema: { type: 'object' },
  secrets: [],
  ...part,
});

/** Indexed access under `noUncheckedIndexedAccess` — fails loudly instead of asserting non-null. */
const at = <T>(items: readonly T[], index: number): T => {
  const item = items[index];

  if (item === undefined) {
    throw new Error(`Fixture is missing expected element at index ${index}`);
  }

  return item;
};

describe('validatePluginManifest', () => {
  describe('happy path', () => {
    it('accepts the baseline fixture and returns the parsed manifest', () => {
      const result = validatePluginManifest(manifest(), options);

      expect(result.manifest.slug).toBe('acme.demo-sink');
      expect(result.warnings).toHaveLength(0);
    });

    it('defaults consentScope to server on normalized permission checks', () => {
      const input = manifest();
      const first = at(input.permissions.checks, 0);
      input.permissions.checks = [
        { slug: first.slug, required: first.required, reason: first.reason },
        ...input.permissions.checks.slice(1),
      ];

      const result = validatePluginManifest(input, options);

      expect(result.permissionChecks[0]?.consentScope).toBe('server');
    });

    it('partitions external permission checks for the install pipeline without validating their existence', () => {
      const result = validatePluginManifest(manifest(), options);

      expect(result.externalPermissionChecks).toEqual(['feedback:read']);
    });

    it('resolves check routing on normalized checks: declared bare slugs expand, core slugs pass through', () => {
      const result = validatePluginManifest(manifest(), options);

      expect(result.permissionChecks[0]).toEqual(
        expect.objectContaining({
          slug: 'manage:digest',
          origin: 'plugin',
          canonicalSlug: 'plugin|acme.demo-sink|manage:digest',
        }),
      );
      expect(result.permissionChecks[1]).toEqual(
        expect.objectContaining({ slug: 'feedback:read', origin: 'core', canonicalSlug: 'feedback:read' }),
      );
    });

    it('expands every declares entry into declaredPermissions — the PluginPermission seed input', () => {
      const result = validatePluginManifest(manifest(), options);

      expect(result.declaredPermissions).toEqual([
        { bareSlug: 'manage:digest', canonicalSlug: 'plugin|acme.demo-sink|manage:digest' },
      ]);
    });
  });

  describe('structural rejection (SCHEMA_INVALID)', () => {
    it('rejects non-object input', () => {
      expectRejection('not a manifest', ManifestErrorCode.SCHEMA_INVALID);
    });

    it('rejects unknown top-level keys (strict object)', () => {
      expectRejection({ ...manifest(), sneaky: true }, ManifestErrorCode.SCHEMA_INVALID);
    });

    it('rejects an invalid category enum value with the offending path', () => {
      const error = expectRejection({ ...manifest(), category: 'time-machine' }, ManifestErrorCode.SCHEMA_INVALID);

      expect(error.issues.some((issue) => issue.path === 'category')).toBe(true);
    });

    it('rejects an invalid executionMode', () => {
      expectRejection({ ...manifest(), executionMode: 'kernel-module' }, ManifestErrorCode.SCHEMA_INVALID);
    });

    it("accepts executionMode 'separate-process' (#197)", () => {
      const result = validatePluginManifest({ ...manifest(), executionMode: 'separate-process' }, options);

      expect(result.manifest.executionMode).toBe('separate-process');
    });

    it("rejects the retired executionMode 'worker' (#197)", () => {
      expectRejection({ ...manifest(), executionMode: 'worker' }, ManifestErrorCode.SCHEMA_INVALID);
    });

    it('rejects a malformed slug', () => {
      expectRejection({ ...manifest(), slug: 'Demo_Sink!' }, ManifestErrorCode.SCHEMA_INVALID);
    });

    it('rejects a non-integer metadataSchemaVersion', () => {
      expectRejection({ ...manifest(), metadataSchemaVersion: 1.5 }, ManifestErrorCode.SCHEMA_INVALID);
    });

    it('rejects an invalid topic payloadSchemaVersion', () => {
      const input = manifest();
      expectRejection(
        { ...input, topics: [{ ...at(input.topics, 0), payloadSchemaVersion: 0 }] },
        ManifestErrorCode.SCHEMA_INVALID,
      );
    });

    it('renders structural paths in the same bracket notation as semantic issues', () => {
      const input = manifest();
      const error = expectRejection(
        { ...input, topics: [{ ...at(input.topics, 0), payloadSchemaVersion: 0 }] },
        ManifestErrorCode.SCHEMA_INVALID,
      );

      expect(error.issues.some((issue) => issue.path === 'topics[0].payloadSchemaVersion')).toBe(true);
    });
  });

  describe('version and compatibility', () => {
    it('rejects a non-semver version', () => {
      expectRejection(manifest({ version: 'one.two' }), ManifestErrorCode.VERSION_INVALID);
    });

    it.each([
      ['v1.2.0', "'v1.2.0' must be written as '1.2.0'"],
      [' 1.2.0 ', "' 1.2.0 ' must be written as '1.2.0'"],
      [
        '1.2.0+build.7',
        "'1.2.0+build.7' must be written as '1.2.0': build metadata doesn't tell versions apart, so bump a prerelease instead, such as '1.2.1-dev.1'",
      ],
      [
        '1.2.0-beta.1+build.7',
        "'1.2.0-beta.1+build.7' must be written as '1.2.0-beta.1': build metadata doesn't tell versions apart, so bump a prerelease instead, such as '1.2.0-beta.2'",
      ],
      // The next patch would pass Number.MAX_SAFE_INTEGER, which semver
      // refuses, so the hint names no example rather than an invalid one.
      [
        '1.2.9007199254740991+build.7',
        "'1.2.9007199254740991+build.7' must be written as '1.2.9007199254740991': build metadata doesn't tell versions apart, so bump a prerelease instead",
      ],
    ])('refuses %p, which semver reads but writes differently, naming the form to write (#318)', (version, message) => {
      const error = expectRejection(manifest({ version }), ManifestErrorCode.VERSION_NOT_CANONICAL);

      expect(error.issues).toContainEqual(
        expect.objectContaining({ code: ManifestErrorCode.VERSION_NOT_CANONICAL, message, path: 'version' }),
      );
    });

    it('reports a version semver cannot read once, as VERSION_INVALID only (#318)', () => {
      const error = expectRejection(manifest({ version: 'one.two' }), ManifestErrorCode.VERSION_INVALID);

      expect(error.issues.map((issue) => issue.code)).not.toContain(ManifestErrorCode.VERSION_NOT_CANONICAL);
    });

    it('accepts a prerelease version as written (#318)', () => {
      expect(() => validatePluginManifest(manifest({ version: '1.3.0-beta.2' }), options)).not.toThrow();
    });

    it('rejects an invalid bgeCompat range', () => {
      expectRejection(manifest({ bgeCompat: '>=not-a-version' }), ManifestErrorCode.BGE_COMPAT_INVALID_RANGE);
    });

    it('rejects when the running BGE version does not satisfy bgeCompat', () => {
      expectRejection(manifest({ bgeCompat: '>=9.0.0' }), ManifestErrorCode.BGE_COMPAT_UNSATISFIED);
    });

    it('accepts a satisfied range against a prerelease BGE version', () => {
      const result = validatePluginManifest(manifest(), { ...options, bgeVersion: '0.3.0-beta.1' });

      expect(result.manifest.bgeCompat).toBe('>=0.1.0');
    });

    it('skips the satisfaction check (but not range-shape validation) when enforceBgeCompat is false', () => {
      const result = validatePluginManifest(manifest({ bgeCompat: '>=9.0.0' }), {
        ...options,
        enforceBgeCompat: false,
      });

      expect(result.manifest.bgeCompat).toBe('>=9.0.0');
      expectRejection(manifest({ bgeCompat: '>=not-a-version' }), ManifestErrorCode.BGE_COMPAT_INVALID_RANGE, {
        ...options,
        enforceBgeCompat: false,
      });
    });
  });

  describe('localization rules', () => {
    it('rejects a localized map missing the configured default locale', () => {
      expectRejection(manifest({ displayName: { de: 'Nur Deutsch' } }), ManifestErrorCode.LOCALE_DEFAULT_MISSING);
    });

    it('matches the default locale case-insensitively (BCP 47 canonical comparison)', () => {
      const result = validatePluginManifest(manifest({ displayName: { EN: 'Hello' } }), options);

      expect(result.manifest.displayName).toEqual({ EN: 'Hello' });
    });

    it('throws RangeError on a malformed defaultLocale option — server misconfiguration, not a manifest issue', () => {
      expect(() => validatePluginManifest(manifest(), { ...options, defaultLocale: 'de_DE' })).toThrow(RangeError);
    });

    it('throws RangeError on a malformed bgeVersion option — server misconfiguration, not a manifest issue', () => {
      expect(() => validatePluginManifest(manifest(), { ...options, bgeVersion: 'not-a-version' })).toThrow(RangeError);
    });

    it('rejects malformed BCP 47 locale keys', () => {
      const error = expectRejection(
        manifest({ description: { en: 'Fine.', 'de_DE!': 'Kaputt' } }),
        ManifestErrorCode.LOCALE_TAG_INVALID,
      );

      expect(error.issues.some((issue) => issue.path === 'description.de_DE!')).toBe(true);
    });

    it('applies locale rules to nested localized fields (feature displayName)', () => {
      const input = manifest();
      input.features = [{ ...at(input.features, 0), displayName: { fr: 'Résumé' } }];

      expectRejection(input, ManifestErrorCode.LOCALE_DEFAULT_MISSING);
    });
  });

  describe('permission grammar & routing', () => {
    it('rejects a declares entry whose first segment is not an Action verb (structural)', () => {
      expectRejection(
        manifest({ permissions: { declares: ['game:read'], checks: [] } }),
        ManifestErrorCode.SCHEMA_INVALID,
      );
    });

    it('rejects a legacy plugin:-prefixed declares entry — the envelope is generated, never written', () => {
      expectRejection(
        manifest({ permissions: { declares: ['plugin:acme.demo-sink:digest:manage'], checks: [] } }),
        ManifestErrorCode.SCHEMA_INVALID,
      );
    });

    it('rejects a declares entry carrying the | delimiter (structural)', () => {
      expectRejection(
        manifest({ permissions: { declares: ['plugin|acme.demo-sink|manage:digest'], checks: [] } }),
        ManifestErrorCode.SCHEMA_INVALID,
      );
    });

    it('rejects duplicate declares entries', () => {
      expectRejection(
        manifest({
          permissions: { declares: ['manage:digest', 'manage:digest'], checks: [] },
        }),
        ManifestErrorCode.PERMISSION_DECLARE_DUPLICATE,
      );
    });

    it('rejects a legacy plugin:-prefixed check slug with migration guidance instead of misrouting it as core', () => {
      const input = manifest();
      input.permissions.checks = [
        { slug: 'plugin:other-plugin:secrets:read', required: false, reason: 'Reads the other plugin secrets store.' },
      ];

      const error = expectRejection(input, ManifestErrorCode.PERMISSION_CHECK_SHAPE);

      expect(error.issues.some((issue) => issue.message.includes('envelope is generated'))).toBe(true);
    });

    it('rejects a check slug carrying the canonical | envelope — checks reference bare or core slugs only', () => {
      const input = manifest();
      input.permissions.checks = [
        { slug: 'plugin|acme.demo-sink|manage:digest', required: false, reason: 'Hand-wrote the generated envelope.' },
      ];

      expectRejection(input, ManifestErrorCode.PERMISSION_CHECK_SHAPE);
    });

    it('routes a bare-shaped check absent from declares into the core partition (existence checked at install)', () => {
      const input = manifest();
      input.permissions.checks = [
        {
          slug: 'read:undeclared_thing',
          required: false,
          reason: 'Uses a permission it may have forgotten to declare.',
        },
      ];

      const result = validatePluginManifest(input, options);

      expect(result.externalPermissionChecks).toEqual(['read:undeclared_thing']);
      expect(result.permissionChecks[0]?.origin).toBe('core');
    });

    it('a declared bare slug shadows an identically named core slug — the check routes to the plugin catalog', () => {
      const input = manifest({ permissions: { declares: ['read:game'], checks: [] } });
      input.permissions.checks = [
        { slug: 'read:game', required: false, reason: 'References its own declared read:game catalog entry.' },
      ];

      const result = validatePluginManifest(input, options);

      expect(result.permissionChecks[0]?.canonicalSlug).toBe('plugin|acme.demo-sink|read:game');
      expect(result.externalPermissionChecks).toEqual([]);
    });

    it.each([
      'read:public_content',
      'create:feedback_report',
      'read:event_occurrence',
      'update:event_attendee:status:self',
      'manage:quota:household_member',
    ])("accepts core permission slug '%s' (underscore segments, matching the seeded vocabulary)", (slug) => {
      const input = manifest();
      input.permissions.checks = [
        { slug, required: false, reason: `Requests the seeded ${slug} permission for its digest.` },
      ];

      const result = validatePluginManifest(input, options);

      expect(result.externalPermissionChecks).toEqual([slug]);
    });

    it('rejects a check slug that matches no known shape', () => {
      const input = manifest();
      input.permissions.checks = [
        { slug: 'NotAPermissionSlug', required: false, reason: 'Shaped like nothing recognizable here.' },
      ];

      expectRejection(input, ManifestErrorCode.PERMISSION_CHECK_SHAPE);
    });

    it('rejects duplicate check slugs', () => {
      const input = manifest();
      input.permissions.checks = [
        { slug: 'feedback:read', required: false, reason: 'Reads submitted feedback for the digest.' },
        { slug: 'feedback:read', required: false, reason: 'Reads submitted feedback for the digest.' },
      ];

      expectRejection(input, ManifestErrorCode.PERMISSION_CHECK_DUPLICATE);
    });
  });

  describe('reason quality', () => {
    it('rejects a reason below the minimum length', () => {
      const input = manifest();
      input.permissions.checks = [{ slug: 'feedback:read', required: false, reason: 'short' }];

      expectRejection(input, ManifestErrorCode.REASON_TRIVIAL);
    });

    it('rejects low-effort reason text per locale with the locale in the path', () => {
      const input = manifest();
      input.permissions.checks = [
        {
          slug: 'feedback:read',
          required: false,
          reason: { en: 'Reads submitted feedback for the digest.', de: 'todo' },
        },
      ];

      const error = expectRejection(input, ManifestErrorCode.REASON_TRIVIAL);

      expect(error.issues.some((issue) => issue.path === 'permissions.checks[0].reason.de')).toBe(true);
    });

    it('honors a custom minReasonLength', () => {
      const input = manifest();
      input.permissions.checks = [{ slug: 'feedback:read', required: false, reason: 'Reads feedback rows.' }];

      const result = validatePluginManifest(input, { ...options, minReasonLength: 5 });

      expect(result.externalPermissionChecks).toContain('feedback:read');
    });
  });

  describe('feature references', () => {
    it('rejects a check referencing an unknown feature', () => {
      const input = manifest();
      input.permissions.checks = [
        {
          slug: 'feedback:read',
          required: false,
          reason: 'Reads submitted feedback for the digest.',
          feature: 'ghost-feature',
        },
      ];

      expectRejection(input, ManifestErrorCode.FEATURE_REF_UNKNOWN);
    });

    it('rejects duplicate feature names', () => {
      const input = manifest();
      input.features = [at(input.features, 0), { ...at(input.features, 0) }];

      expectRejection(input, ManifestErrorCode.FEATURE_NAME_DUPLICATE);
    });
  });

  describe('network.outboundDomains', () => {
    it.each([
      'https://api.example.com',
      'api.example.com:0',
      '*.example.com',
      '192.168.0.10',
      'API.example.com',
      'localhost',
    ])("rejects '%s' as an outbound domain", (domain) => {
      expectRejection(manifest({ network: { outboundDomains: [domain] } }), ManifestErrorCode.OUTBOUND_DOMAIN_INVALID);
    });

    it('rejects duplicated domains', () => {
      expectRejection(
        manifest({ network: { outboundDomains: ['api.example.com', 'api.example.com'] } }),
        ManifestErrorCode.OUTBOUND_DOMAIN_DUPLICATE,
      );
    });

    it('accepts a host with a port and punycode FQDNs', () => {
      validatePluginManifest(manifest({ network: { outboundDomains: ['api.example.com:8443'] } }), options);
      validatePluginManifest(manifest({ network: { outboundDomains: ['example.xn--p1ai'] } }), options);
      validatePluginManifest(manifest({ network: { outboundDomains: ['xn--bcher-kva.example'] } }), options);
    });
  });

  describe('topics', () => {
    it('rejects a structurally invalid topic name', () => {
      const input = manifest();
      expectRejection(
        { ...input, topics: [{ ...at(input.topics, 0), name: 'Digest..Prefs' }] },
        ManifestErrorCode.SCHEMA_INVALID,
      );
    });

    it('rejects duplicate topic names', () => {
      const input = manifest();
      input.topics = [at(input.topics, 0), { ...at(input.topics, 0) }];

      expectRejection(input, ManifestErrorCode.TOPIC_NAME_DUPLICATE);
    });
  });

  describe('events', () => {
    it('rejects duplicate emitted events', () => {
      expectRejection(
        manifest({
          events: { subscribes: [], emits: ['plugin.acme.demo-sink.digest-sent', 'plugin.acme.demo-sink.digest-sent'] },
        }),
        ManifestErrorCode.EVENT_EMIT_DUPLICATE,
      );
    });

    it('rejects duplicate subscribe patterns', () => {
      expectRejection(
        manifest({ events: { subscribes: ['feedback.created', 'feedback.created'], emits: [] } }),
        ManifestErrorCode.EVENT_SUBSCRIBE_DUPLICATE,
      );
    });

    it('rejects an emitted event outside the plugin namespace', () => {
      expectRejection(
        manifest({ events: { subscribes: [], emits: ['game.import.completed'] } }),
        ManifestErrorCode.EVENT_EMIT_NAMESPACE,
      );
    });

    it('rejects a malformed emitted event name', () => {
      expectRejection(
        manifest({ events: { subscribes: [], emits: ['plugin.acme.demo-sink.'] } }),
        ManifestErrorCode.EVENT_NAME_INVALID,
      );
    });

    it('rejects a malformed subscribe pattern structurally', () => {
      expectRejection(manifest({ events: { subscribes: ['..broken'], emits: [] } }), ManifestErrorCode.SCHEMA_INVALID);
    });
  });

  describe('jobs', () => {
    it('rejects a queue outside the plugin namespace', () => {
      expectRejection(manifest({ jobs: { queues: ['digest'], schedules: [] } }), ManifestErrorCode.QUEUE_NAMESPACE);
    });

    // BullMQ refuses a queue name containing `:`, so the colon form can never
    // be registered (#462).
    it('rejects the colon form, which BullMQ cannot register', () => {
      expectRejection(
        manifest({ jobs: { queues: ['plugin:acme.demo-sink:digest'], schedules: [] } }),
        ManifestErrorCode.QUEUE_NAMESPACE,
      );
    });

    it.each([
      ['a colon', 'plugin.acme.demo-sink.digest:weekly'],
      ['braces, which would move the hash tag', 'plugin.acme.demo-sink.{digest}'],
      ['a dot', 'plugin.acme.demo-sink.digest.weekly'],
      ['uppercase', 'plugin.acme.demo-sink.Digest'],
    ])('rejects a queue name after the prefix with %s', (_label, queue) => {
      const error = expectRejection(
        manifest({ jobs: { queues: [queue], schedules: [] } }),
        ManifestErrorCode.QUEUE_NAME_INVALID,
      );

      expect(error.issues).toEqual([expect.objectContaining({ path: 'jobs.queues[0]' })]);
    });

    it('rejects duplicate queues', () => {
      expectRejection(
        manifest({ jobs: { queues: ['plugin.acme.demo-sink.digest', 'plugin.acme.demo-sink.digest'], schedules: [] } }),
        ManifestErrorCode.QUEUE_DUPLICATE,
      );
    });

    it('rejects an invalid cron expression', () => {
      expectRejection(
        manifest({ jobs: { queues: [], schedules: [{ name: 'weekly-digest', cron: 'every monday at nine' }] } }),
        ManifestErrorCode.CRON_INVALID,
      );
    });

    it('accepts a 6-field cron expression', () => {
      validatePluginManifest(
        manifest({ jobs: { queues: [], schedules: [{ name: 'weekly-digest', cron: '0 0 9 * * 1' }] } }),
        options,
      );
    });

    it('rejects invalid and duplicate schedule names', () => {
      const error = expectRejection(
        manifest({
          jobs: {
            queues: [],
            schedules: [
              { name: 'Weekly Digest', cron: '0 9 * * 1' },
              { name: 'sweep', cron: '0 9 * * 1' },
              { name: 'sweep', cron: '0 9 * * 1' },
            ],
          },
        }),
        ManifestErrorCode.SCHEDULE_NAME_INVALID,
      );

      expect(error.has(ManifestErrorCode.SCHEDULE_NAME_DUPLICATE)).toBe(true);
    });
  });

  describe('storage declarations (shape-enforced, execution-inert)', () => {
    it('accepts a bare table name: the server builds the real one (#1856)', () => {
      const input = manifest({ storage: { ownTables: ['digests'], readsCore: [], writesCore: [] } });

      expect(validatePluginManifest(input, options).manifest.storage.ownTables).toEqual(['digests']);
    });

    it.each(['a', 'a'.repeat(63)])("accepts '%s', at a limit of a table name's length (#1856)", (name) => {
      const input = manifest({ storage: { ownTables: [name], readsCore: [], writesCore: [] } });

      expect(validatePluginManifest(input, options).manifest.storage.ownTables).toEqual([name]);
    });

    it.each(['MyDigests', '1_digests', 'my-digests', 'a'.repeat(64)])(
      "refuses '%s' as a table name (#1856)",
      (name) => {
        expectRejection(
          manifest({ storage: { ownTables: [name], readsCore: [], writesCore: [] } }),
          ManifestErrorCode.OWN_TABLE_NAME_INVALID,
        );
      },
    );

    it('rejects duplicate own tables', () => {
      expectRejection(
        manifest({ storage: { ownTables: ['digests', 'digests'], readsCore: [], writesCore: [] } }),
        ManifestErrorCode.OWN_TABLE_DUPLICATE,
      );
    });

    it('rejects a non-PascalCase core model reference structurally', () => {
      expectRejection(
        manifest({ storage: { ownTables: [], readsCore: ['feedback rows'], writesCore: [] } }),
        ManifestErrorCode.SCHEMA_INVALID,
      );
    });
  });

  describe('updateCheck', () => {
    it('rejects a non-https update check URL', () => {
      expectRejection(
        manifest({ updateCheck: { url: 'http://plugin.example.com/latest.json' } }),
        ManifestErrorCode.UPDATE_CHECK_URL_INVALID,
      );
    });

    it('rejects an unparseable update check URL', () => {
      expectRejection(manifest({ updateCheck: { url: 'not a url' } }), ManifestErrorCode.UPDATE_CHECK_URL_INVALID);
    });
  });

  describe('warnings (non-fatal author guidance)', () => {
    it('warns on a required permission at household/user consent scope', () => {
      // Household-scope manifest: on a SERVER-scope plugin this combination is
      // now a SCOPE_INCOHERENT error, and warnings only surface on success.
      const input = manifest({ scope: 'household' });
      input.permissions.declares = [...input.permissions.declares, 'update:calendar'];
      input.permissions.checks = [
        ...input.permissions.checks,
        {
          slug: 'update:calendar',
          required: true,
          reason: 'Writes digest reminders to the household calendar.',
          consentScope: 'household',
        },
      ];

      const result = validatePluginManifest(input, options);

      expect(result.warnings).toEqual([
        expect.objectContaining({
          code: ManifestWarningCode.REQUIRED_UNIT_SCOPE_PERMISSION,
          path: 'permissions.checks[2]',
        }),
      ]);
    });
  });

  // The server, not the manifest, decides where a plugin runs. Install and
  // update staging pass the categories that can run in a separate process;
  // the author CLI and the loader's re-validation pass none (#197, #579).
  describe('execution mode (#197)', () => {
    const separateProcess: ManifestValidationOptions = {
      ...options,
      separateProcessCategories: new Set(['data-gateway']),
    };

    it('collects EXECUTION_MODE_UNSUPPORTED alongside other issues (#579)', () => {
      const input = manifest({
        executionMode: 'separate-process',
        updateCheck: { url: 'http://plugin.example.com/latest.json' },
      });

      const error = expectRejection(input, ManifestErrorCode.EXECUTION_MODE_UNSUPPORTED, separateProcess);

      expect(error.issues).toEqual(
        expect.arrayContaining([
          {
            code: ManifestErrorCode.EXECUTION_MODE_UNSUPPORTED,
            path: 'executionMode',
            params: { category: 'feedback-sink' },
            message:
              "This plugin asks to run in its own process, and plugins of the 'feedback-sink' category can't run that way yet.",
          },
          expect.objectContaining({ code: ManifestErrorCode.UPDATE_CHECK_URL_INVALID }),
        ]),
      );
      expect(error.issues).toHaveLength(2);
    });

    it('accepts a separate-process request in a category that can run apart (#579)', () => {
      const result = validatePluginManifest(
        manifest({ category: 'data-gateway', executionMode: 'separate-process' }),
        separateProcess,
      );

      expect(result.manifest.executionMode).toBe('separate-process');
      expect(result.warnings).toEqual([]);
    });

    it('no execution mode check without the option', () => {
      const unsupported = validatePluginManifest(manifest({ executionMode: 'separate-process' }), options);
      const inProcess = validatePluginManifest(manifest({ category: 'data-gateway', executionMode: 'in-process' }), {
        ...options,
        separateProcessCategories: undefined,
      });

      expect(unsupported.manifest.executionMode).toBe('separate-process');
      expect(unsupported.warnings).toEqual([]);
      expect(inProcess.warnings).toEqual([]);
    });

    it('warns IN_PROCESS_REQUESTED only for a category that can run apart', () => {
      const apart = validatePluginManifest(
        manifest({ category: 'data-gateway', executionMode: 'in-process' }),
        separateProcess,
      );
      const inside = validatePluginManifest(manifest({ executionMode: 'in-process' }), separateProcess);
      const silent = validatePluginManifest(
        { ...manifest({ category: 'data-gateway' }), executionMode: undefined },
        separateProcess,
      );

      expect(apart.warnings).toEqual([
        {
          code: ManifestWarningCode.IN_PROCESS_REQUESTED,
          path: 'executionMode',
          params: {},
          message:
            "The plugin's author asks to run it inside the server. It runs in its own process unless a server admin chooses otherwise.",
        },
      ]);
      expect(inside.warnings).toEqual([]);
      expect(silent.warnings).toEqual([]);
    });
  });

  describe('scope coherence', () => {
    it("rejects a server-scope plugin requesting 'household'-consentable permission — no HouseholdPlugin surface exists to collect that consent", () => {
      const input = manifest();
      input.permissions.checks = [
        {
          slug: 'feedback:read',
          required: false,
          reason: 'Reads submitted feedback to compose the weekly digest.',
          consentScope: 'household',
        },
      ];

      const error = expectRejection(input, ManifestErrorCode.SCOPE_INCOHERENT);

      expect(error.issues.some((issue) => issue.path === 'permissions.checks[0].consentScope')).toBe(true);
    });

    it("accepts 'user'-consentable permissions on a SERVER-scope plugin — UserPlugin is the per-user enable surface at any plugin scope (#225)", () => {
      const input = manifest();
      input.permissions.checks = [
        ...input.permissions.checks,
        {
          slug: 'read:user_digest',
          required: false,
          reason: 'Reads the digest each member curated for themselves.',
          consentScope: 'user',
        },
      ];

      const result = validatePluginManifest(input, options);

      expect(result.permissionChecks.at(-1)?.consentScope).toBe('user');
    });

    it('accepts per-unit consent scopes and household settings on a household-scope plugin (coherence control)', () => {
      const input = manifest({ scope: 'household', config: { household: settingsPart({ required: true }) } });
      input.permissions.checks = [
        ...input.permissions.checks,
        {
          slug: 'read:public_content',
          required: false,
          reason: 'Shows public content excerpts inside per-user digests.',
          consentScope: 'user',
        },
      ];

      const result = validatePluginManifest(input, options);

      expect(result.permissionChecks[2]?.consentScope).toBe('user');
    });

    it('does NOT reject household/user-scoped topics on a server-scope plugin — topic subscription is a per-user opt-in (#196), not a PluginGrant', () => {
      // The baseline fixture is exactly this shape (scope 'server', user topic)
      // and stays valid by design.
      const result = validatePluginManifest(manifest(), options);

      expect(result.manifest.topics[0]?.scope).toBe('user');
    });
  });

  describe('settings parts and secrets (#581)', () => {
    /** A user-scope request, so a user part has a consent unit to belong to. */
    const userScopeCheck: PluginManifest['permissions']['checks'][number] = {
      slug: 'read:user_digest',
      required: false,
      reason: 'Reads the digest each member curated for themselves.',
      consentScope: 'user',
    };

    const secret = (name: string): PluginSecretDeclaration => ({ name, label: { en: 'A secret' }, required: false });

    it('accepts a manifest with no config at all (#581)', () => {
      const input: Record<string, unknown> = { ...manifest() };
      delete input['config'];

      const result = validatePluginManifest(input, options);

      expect(result.manifest.config).toEqual({});
    });

    it("defaults a part's secrets to an empty list (#581)", () => {
      const input = { ...manifest(), config: { server: { schema: { type: 'object' } } } };

      const result = validatePluginManifest(input, options);

      expect(result.manifest.config.server).toEqual({ schema: { type: 'object' }, secrets: [] });
    });

    it('accepts a part for each kind of consent unit the plugin can have (#581)', () => {
      const input = manifest({
        scope: 'household',
        config: { household: settingsPart({ required: true }), user: settingsPart({ required: false }) },
      });
      input.permissions.checks = [...input.permissions.checks, userScopeCheck];

      const result = validatePluginManifest(input, options);

      expect(Object.keys(result.manifest.config).sort()).toEqual(['household', 'server', 'user']);
    });

    it('refuses a household part on a server-scope plugin (#581)', () => {
      const error = expectRejection(
        manifest({ config: { household: settingsPart({ required: false }) } }),
        ManifestErrorCode.SCOPE_INCOHERENT,
      );

      expect(error.issues).toEqual([
        expect.objectContaining({ code: ManifestErrorCode.SCOPE_INCOHERENT, path: 'config.household' }),
      ]);
    });

    it('refuses a user part when no permission is requested at user scope (#581)', () => {
      // No user can switch the plugin on, so no user could hold the settings (#1150).
      const error = expectRejection(
        manifest({ scope: 'household', config: { user: settingsPart({ required: false }) } }),
        ManifestErrorCode.SCOPE_INCOHERENT,
      );

      expect(error.issues).toEqual([
        expect.objectContaining({ code: ManifestErrorCode.SCOPE_INCOHERENT, path: 'config.user' }),
      ]);
    });

    it.each<[string, PluginManifestOverrides['config'], ManifestErrorCode, string]>([
      [
        "the invalid name 'api-key'",
        { server: { schema: { type: 'object' }, secrets: [secret('api-key')] } },
        ManifestErrorCode.SECRET_NAME_INVALID,
        'config.server.secrets[0].name',
      ],
      [
        "the invalid name 'Key'",
        { server: { schema: { type: 'object' }, secrets: [secret('Key')] } },
        ManifestErrorCode.SECRET_NAME_INVALID,
        'config.server.secrets[0].name',
      ],
      [
        "the invalid name '1key'",
        { server: { schema: { type: 'object' }, secrets: [secret('1key')] } },
        ManifestErrorCode.SECRET_NAME_INVALID,
        'config.server.secrets[0].name',
      ],
      [
        'a name declared twice in one part',
        { server: { schema: { type: 'object' }, secrets: [secret('apiKey'), secret('apiKey')] } },
        ManifestErrorCode.SECRET_NAME_DUPLICATE,
        'config.server.secrets[1].name',
      ],
      // `constructor` and `prototype` are two of the three names Nest's
      // ValidationPipe strips from every body, and the rest are inherited
      // members a secret name must not shadow (#581).
      ...['constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf'].map(
        (name): [string, PluginManifestOverrides['config'], ManifestErrorCode, string] => [
          `the reserved name '${name}'`,
          { server: { schema: { type: 'object' }, secrets: [secret(name)] } },
          ManifestErrorCode.SECRET_NAME_RESERVED,
          'config.server.secrets[0].name',
        ],
      ),
      [
        "a name that is also a property of the part's schema",
        {
          server: {
            schema: { type: 'object', properties: { webhookUrl: { type: 'string' } } },
            secrets: [secret('webhookUrl')],
          },
        },
        ManifestErrorCode.SECRET_NAME_SHADOWS_SETTING,
        'config.server.secrets[0].name',
      ],
      [
        'a household secret that is also a property of the household schema',
        {
          household: {
            required: false,
            schema: { type: 'object', properties: { apiKey: { type: 'string' } } },
            secrets: [secret('apiKey')],
          },
        },
        ManifestErrorCode.SECRET_NAME_SHADOWS_SETTING,
        'config.household.secrets[0].name',
      ],
    ])(
      'refuses a duplicate, an invalid, a reserved, or a schema-shadowing secret name: %s (#581)',
      (_label, config, code, path) => {
        const error = expectRejection(manifest({ scope: 'household', config }), code);

        expect(error.issues).toEqual([expect.objectContaining({ code, path })]);
      },
    );

    it.each(['constructor', 'prototype', '__proto__'])(
      "refuses the settings property '%s', which no request could set, in any part (#581)",
      (name) => {
        // JSON.parse, because a literal `__proto__` key would set a prototype.
        const schema = JSON.parse(
          `{"type":"object","properties":{"${name}":{"type":"string"},"ok":{"type":"string"}}}`,
        );
        const error = expectRejection(
          manifest({
            scope: 'household',
            config: {
              household: { required: false, schema, secrets: [] },
              server: { schema, secrets: [] },
            },
          }),
          ManifestErrorCode.SETTING_NAME_RESERVED,
        );

        expect(error.issues).toEqual([
          expect.objectContaining({
            code: ManifestErrorCode.SETTING_NAME_RESERVED,
            path: `config.household.schema.properties.${name}`,
            message: expect.stringContaining('could never be set'),
          }),
          expect.objectContaining({
            code: ManifestErrorCode.SETTING_NAME_RESERVED,
            path: `config.server.schema.properties.${name}`,
          }),
        ]);
      },
    );

    it('accepts the inherited method names as settings properties: only the three the server strips are reserved (#581)', () => {
      const schema = { type: 'object', properties: { toString: { type: 'string' }, valueOf: { type: 'string' } } };

      expect(() =>
        validatePluginManifest(manifest({ config: { server: { schema, secrets: [] } } }), options),
      ).not.toThrow();
    });

    it('lets the same secret name appear in two parts: a name is unique within its part (#581)', () => {
      const result = validatePluginManifest(
        manifest({
          scope: 'household',
          config: {
            server: { schema: { type: 'object' }, secrets: [secret('apiKey')] },
            household: settingsPart({ required: false, secrets: [secret('apiKey')] }),
          },
        }),
        options,
      );

      expect(result.manifest.config.household?.secrets).toEqual([secret('apiKey')]);
    });

    it('requires the default locale on a secret label (#581)', () => {
      const error = expectRejection(
        manifest({
          config: {
            server: {
              schema: { type: 'object' },
              secrets: [
                { name: 'apiKey', label: { de: 'API-Schlüssel' }, description: { de: 'Nur Deutsch' }, required: true },
              ],
            },
          },
        }),
        ManifestErrorCode.LOCALE_DEFAULT_MISSING,
      );

      expect(error.issues.map((issue) => issue.path)).toEqual([
        'config.server.secrets[0].label',
        'config.server.secrets[0].description',
      ]);
    });

    it('refuses the old config.schema and requiresHouseholdConfig keys (#581)', () => {
      const error = expectRejection(
        { ...manifest(), config: { schema: { type: 'object' }, requiresHouseholdConfig: false } },
        ManifestErrorCode.SCHEMA_INVALID,
      );

      expect(error.issues).toEqual([
        expect.objectContaining({
          code: ManifestErrorCode.SCHEMA_INVALID,
          path: 'config',
          message: expect.stringMatching(/schema.*requiresHouseholdConfig/),
        }),
      ]);
    });

    it('refuses a household part without required: it says whether a switch-on needs settings (#581)', () => {
      const error = expectRejection(
        { ...manifest({ scope: 'household' }), config: { household: { schema: { type: 'object' } } } },
        ManifestErrorCode.SCHEMA_INVALID,
      );

      expect(error.issues.some((issue) => issue.path === 'config.household.required')).toBe(true);
    });
  });

  describe('plugin slug (#1102)', () => {
    /** Rebuilds every slug-namespaced field so ONLY the rules for the slug are exercised. */
    const manifestWithSlug = (slug: string): PluginManifest =>
      manifest({
        slug,
        permissions: {
          // Bare form is slug-independent by construction — the
          // envelope regenerates from whatever slug is under test.
          declares: ['manage:digest'],
          checks: [
            {
              slug: 'manage:digest',
              required: true,
              reason: { en: 'Stores and manages the digest configuration it owns.' },
              consentScope: 'server',
            },
          ],
        },
        events: { subscribes: [], emits: [`plugin.${slug}.digest-sent`] },
        jobs: { queues: [`plugin.${slug}.digest`], schedules: [] },
      });

    it.each([
      'alice.s3-storage',
      '4lice.s3-storage',
      'my-org.s3-storage',
      'a.s3-storage',
      `${'a'.repeat(39)}.${'b'.repeat(64)}`,
    ])("accepts '%s' and the events and queues named after it (#1102)", (slug) => {
      expect(validatePluginManifest(manifestWithSlug(slug), options).manifest.slug).toBe(slug);
    });

    it.each([
      's3-storage',
      'Alice.s3-storage',
      'alice/s3-storage',
      'alice.s3.storage',
      '-alice.s3-storage',
      'alice-.s3-storage',
      'al--ice.s3-storage',
      `${'a'.repeat(40)}.s3-storage`,
      '.s3-storage',
      'alice.',
    ])("refuses '%s' as a plugin slug (#1102)", (slug) => {
      expectRejection(manifestWithSlug(slug), ManifestErrorCode.SCHEMA_INVALID);
    });

    it.each(['installed.s3-storage', 'load-failed.s3-storage'])(
      "refuses '%s': the author part is reserved (#1102)",
      (slug) => {
        const error = expectRejection(manifestWithSlug(slug), ManifestErrorCode.SLUG_RESERVED);

        expect(error.issues).toEqual([
          expect.objectContaining({ code: ManifestErrorCode.SLUG_RESERVED, path: 'slug' }),
        ]);
      },
    );

    it("accepts a reserved word as the plugin's own name (#1102)", () => {
      expect(validatePluginManifest(manifestWithSlug('alice.installed'), options).manifest.slug).toBe(
        'alice.installed',
      );
    });

    it.each(['plugin.4lice.s3-storage.*', 'plugin.4lice.s3-storage.digest-sent'])(
      "accepts a subscription to '%s', whose author name starts with a digit (#1102)",
      (pattern) => {
        const input = manifest({ events: { subscribes: [pattern], emits: [] } });

        expect(validatePluginManifest(input, options).manifest.events.subscribes).toEqual([pattern]);
      },
    );
  });

  describe('collect-all behavior', () => {
    it('aggregates every semantic issue in a single throw', () => {
      const input = manifest({
        version: 'one.two',
        bgeCompat: '>=9.0.0',
        network: { outboundDomains: ['HTTPS://bad'] },
        jobs: { queues: ['wrong'], schedules: [] },
      });

      const error = expectRejection(input, ManifestErrorCode.VERSION_INVALID);

      expect(error.has(ManifestErrorCode.BGE_COMPAT_UNSATISFIED)).toBe(true);
      expect(error.has(ManifestErrorCode.OUTBOUND_DOMAIN_INVALID)).toBe(true);
      expect(error.has(ManifestErrorCode.QUEUE_NAMESPACE)).toBe(true);
      expect(error.issues.length).toBeGreaterThanOrEqual(4);
    });
  });
});
