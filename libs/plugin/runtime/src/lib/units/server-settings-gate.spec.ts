import type { Prisma } from '@bge/database';
import type { PluginManifestValidationResult } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { PluginConfigSchemaUnusableError } from '../config/config-schema.errors';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { activeManifestOf } from '../manifest/active-manifest';
import {
  assertServerSettingsAdmitSwitchOn,
  serverUnitDormancyOf,
  throwConfigSchemaUnusable,
} from './server-settings-gate';
import { PluginServerSettingsRequiredError } from './unit.errors';

describe("the server's settings gate (#697)", () => {
  const requiringSchema = {
    type: 'object',
    properties: { webhookUrl: { type: 'string' } },
    required: ['webhookUrl'],
  };

  /**
   * The re-validated active manifest a switch-on hands the gate: `schema` is
   * the `server` part's, and the `household` part refuses everything, so a
   * test that passes is judged by the server part alone (#581).
   */
  const validatedWith = (schema: Record<string, unknown>): PluginManifestValidationResult => ({
    manifest: buildPluginManifest({
      scope: 'household',
      config: { server: { schema }, household: { schema: { not: {} }, required: false } },
    }),
    permissionChecks: [],
    declaredPermissions: [],
    externalPermissionChecks: [],
    warnings: [],
  });

  let configSchema: PluginConfigSchemaService;

  beforeEach(() => {
    configSchema = new PluginConfigSchemaService();
  });

  /** No plugin secret set for the Server unit (#581). */
  const NONE: ReadonlySet<string> = new Set<string>();

  const gate = (schema: Record<string, unknown>, serverConfig: unknown) => () =>
    assertServerSettingsAdmitSwitchOn(configSchema, validatedWith(schema), serverConfig as Prisma.JsonValue, NONE);

  it("reads the Server unit's dormancy from the server's settings alone (#697)", () => {
    const dormancy = (schema: Record<string, unknown>, document: unknown) =>
      serverUnitDormancyOf(configSchema, validatedWith(schema), document as Prisma.JsonValue, NONE);

    expect(dormancy(requiringSchema, { webhookUrl: 'https://server.test' })).toBeNull();
    expect(dormancy(requiringSchema, {})).toBe('needs_configuration');
    expect(dormancy({}, [])).toBe('needs_configuration');
    expect(dormancy({ type: 'no-such-type' }, {})).toBe('unavailable');
  });

  it('admits a switch-on while the server document conforms (#697)', () => {
    expect(gate(requiringSchema, { webhookUrl: 'https://server.test' })).not.toThrow();
    expect(gate({}, {})).not.toThrow();
  });

  it('refuses a switch-on while the active schema rejects the server document, naming the plugin (#697)', () => {
    for (const serverConfig of [{}, { webhookUrl: 42 }]) {
      expect(gate(requiringSchema, serverConfig)).toThrow(
        expect.objectContaining({ constructor: PluginServerSettingsRequiredError, pluginSlug: 'acme.demo-sink' }),
      );
    }
  });

  it('refuses a server document that is not an object, however permissive the schema (#697)', () => {
    // A Json column admits them, and the rule rejects every one (#1151).
    for (const serverConfig of [[], null, 'text', 7]) {
      expect(gate({}, serverConfig)).toThrow(PluginServerSettingsRequiredError);
    }
  });

  it("refuses a schema that cannot be used as unusable, with the compiler's reason, whatever the document (#697)", () => {
    for (const serverConfig of [{}, { webhookUrl: 42 }]) {
      const switchOn = gate({ type: 'no-such-type' }, serverConfig);

      expect(switchOn).toThrow(PluginConfigSchemaUnusableError);
      expect(switchOn).not.toThrow(PluginServerSettingsRequiredError);
      // The compiler's own reason, not the fallback sentence.
      expect(switchOn).not.toThrow('the server settings schema cannot be used');
    }
  });

  it('admits every server document when the manifest has no server part: there are no server settings to fail (#581)', () => {
    const noServerPart: PluginManifestValidationResult = {
      ...validatedWith({}),
      manifest: buildPluginManifest({ scope: 'household', config: { server: undefined } }),
    };

    for (const serverConfig of [{}, { anything: 42 }, null, []]) {
      expect(serverUnitDormancyOf(configSchema, noServerPart, serverConfig as Prisma.JsonValue, NONE)).toBeNull();
      expect(() =>
        assertServerSettingsAdmitSwitchOn(configSchema, noServerPart, serverConfig as Prisma.JsonValue, NONE),
      ).not.toThrow();
    }
  });

  it('refuses a switch-on while a required server secret is not set, and admits it once set (#581)', () => {
    const requiringToken: PluginManifestValidationResult = {
      ...validatedWith({}),
      manifest: buildPluginManifest({
        scope: 'household',
        config: { server: { schema: {}, secrets: [{ name: 'token', label: { en: 'Token' }, required: true }] } },
      }),
    };

    expect(serverUnitDormancyOf(configSchema, requiringToken, {}, NONE)).toBe('needs_configuration');
    expect(() => assertServerSettingsAdmitSwitchOn(configSchema, requiringToken, {}, NONE)).toThrow(
      expect.objectContaining({ constructor: PluginServerSettingsRequiredError, pluginSlug: 'acme.demo-sink' }),
    );
    expect(() => assertServerSettingsAdmitSwitchOn(configSchema, requiringToken, {}, new Set(['token']))).not.toThrow();
  });

  /**
   * The read and the gate judge the server's document through one rule, so
   * they cannot disagree: the gate refuses exactly the documents the read
   * makes every household and user unit `unavailable` over.
   */
  it.each<[string, unknown]>([
    ['{}', {}],
    ['{ webhookUrl: 42 }', { webhookUrl: 42 }],
    ["{ webhookUrl: 'https://x.test' }", { webhookUrl: 'https://x.test' }],
    ['[]', []],
    ['null', null],
  ])('agrees with the rule about the server document %s (#697)', (_name, serverConfig) => {
    const verdict = activeManifestOf(validatedWith(requiringSchema), configSchema).judgeSettings('server', {
      document: serverConfig,
      secrets: new Set<string>(),
    });

    if (verdict === 'conforms') {
      expect(gate(requiringSchema, serverConfig)).not.toThrow();
    } else {
      expect(verdict).toBe('rejected');
      expect(gate(requiringSchema, serverConfig)).toThrow(PluginServerSettingsRequiredError);
    }
  });

  describe('throwConfigSchemaUnusable (#697)', () => {
    it("throws the compiler's reason for a schema that cannot be used (#697)", () => {
      expect(() => throwConfigSchemaUnusable(configSchema, validatedWith({ type: 'no-such-type' }), 'server')).toThrow(
        expect.objectContaining({
          constructor: PluginConfigSchemaUnusableError,
          slug: 'acme.demo-sink',
          // The compiler's own reason, not the fallback sentence.
          detail: expect.not.stringContaining('the config schema cannot be used'),
        }),
      );
    });

    it('still throws the unusable error when the schema compiles after all, so a gate that calls it never admits (#697)', () => {
      // The fallback a gate reaches only if the rule found the schema unusable
      // and establishing it again did not: the caller is refused all the same.
      expect(() => throwConfigSchemaUnusable(configSchema, validatedWith(requiringSchema), 'server')).toThrow(
        expect.objectContaining({
          constructor: PluginConfigSchemaUnusableError,
          detail: 'the server settings schema cannot be used',
        }),
      );
    });
  });
});
