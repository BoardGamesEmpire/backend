import type { HouseholdPlugin, Prisma, UserPlugin } from '@bge/database';
import type { PluginManifestValidationResult, PluginSecretDeclaration } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { PluginConfigSchemaUnusableError } from '../config/config-schema.errors';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { activeManifestOf } from '../manifest/active-manifest';
import { assertHeldSettingsSatisfyGate } from './unit-settings-gate';
import { PluginServerSettingsRequiredError, PluginUnitConfigRequiredError, PluginUnitScopeError } from './unit.errors';

describe('unit settings gate', () => {
  const plugin = { slug: 'acme.demo-sink', version: '1.2.0' };
  /** Fails ajv's meta-schema, so it cannot compile. */
  const unusableSchema = { type: 'no-such-type' };
  const requiringSchema = {
    type: 'object',
    properties: { webhookUrl: { type: 'string' } },
    required: ['webhookUrl'],
  };

  const makeHouseholdRow = (overrides: Partial<HouseholdPlugin> = {}): HouseholdPlugin => ({
    id: 'hp-1',
    householdId: 'hh-1',
    pluginId: 'plugin-1',
    enabled: false,
    config: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  });

  /** The active manifest's settings parts (#581). */
  interface ActiveConfig {
    /** The `household` part's plugin secrets; none when left out (#581). */
    readonly householdSecrets?: readonly PluginSecretDeclaration[];

    /** Leaves the `household` part out of a household-scope manifest. */
    readonly noHouseholdPart?: boolean;

    /** The `household` part's `required`; false when left out. */
    readonly required?: boolean;

    /** The `household` part's schema; `requiringSchema` when left out. */
    readonly schema?: Record<string, unknown>;

    /**
     * The `server` part's schema; a permissive one when left out, so the
     * household's document is what a test judges.
     */
    readonly serverSchema?: Record<string, unknown>;

    /** The `server` part's plugin secrets; none when left out (#581). */
    readonly serverSecrets?: readonly PluginSecretDeclaration[];

    /** The `user` part; left out of the manifest when left out here (#228). */
    readonly user?: {
      readonly required?: boolean;
      readonly schema?: Record<string, unknown>;
      readonly secrets?: readonly PluginSecretDeclaration[];
    };
  }

  /** The re-validated active manifest a consent act hands the gate. */
  const validatedWith = (
    activeConfig: ActiveConfig = {},
    scope: 'household' | 'server' = 'household',
  ): PluginManifestValidationResult => ({
    manifest: buildPluginManifest({
      slug: plugin.slug,
      version: plugin.version,
      scope,
      config: {
        server: {
          schema: activeConfig.serverSchema ?? { type: 'object' },
          secrets: [...(activeConfig.serverSecrets ?? [])],
        },
        household:
          scope === 'household' && activeConfig.noHouseholdPart !== true
            ? {
                schema: activeConfig.schema ?? requiringSchema,
                required: activeConfig.required ?? false,
                secrets: [...(activeConfig.householdSecrets ?? [])],
              }
            : undefined,
        user:
          activeConfig.user === undefined
            ? undefined
            : {
                schema: activeConfig.user.schema ?? requiringSchema,
                required: activeConfig.user.required ?? false,
                secrets: [...(activeConfig.user.secrets ?? [])],
              },
      },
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

  /**
   * The server's document (`Plugin.config`) the gate is handed unless a test
   * says otherwise. It conforms to the default permissive `server` part, so
   * the household's own document is what those tests judge (#697, #581).
   */
  const CONFORMING_SERVER_DOCUMENT = {};

  /** What else the switch-on holds (#581): the secret names set for each unit, and a document it sends. */
  interface Held {
    readonly householdSecrets?: readonly string[];
    readonly serverSecrets?: readonly string[];
    readonly supplied?: Record<string, unknown>;
  }

  const gate =
    (
      existing: HouseholdPlugin | null,
      activeConfig: ActiveConfig = {},
      scope: 'household' | 'server' = 'household',
      serverConfig: Prisma.JsonValue = CONFORMING_SERVER_DOCUMENT,
      held: Held = {},
    ) =>
    () =>
      assertHeldSettingsSatisfyGate(
        configSchema,
        validatedWith(activeConfig, scope),
        'household',
        { existing, secrets: new Set(held.householdSecrets), supplied: held.supplied },
        serverConfig,
        new Set(held.serverSecrets),
      );

  const requiredSecret = (name: string): PluginSecretDeclaration => ({ name, label: { en: name }, required: true });

  const violations = (keyword: string) =>
    expect.objectContaining({
      constructor: PluginUnitConfigRequiredError,
      pluginSlug: 'acme.demo-sink',
      issues: expect.arrayContaining([expect.objectContaining({ keyword })]),
    });

  it('refuses a first switch-on with no document when the manifest requires one (#323)', () => {
    const requiring = gate(null, { schema: {}, required: true });

    expect(requiring).toThrow(
      expect.objectContaining({ constructor: PluginUnitConfigRequiredError, issues: [], documentRequired: true }),
    );
  });

  // A required household part asks for a document on a first switch-on, and
  // the secrets a switch-on sends don't stand in for it, so the refusal says
  // a document is what is missing rather than listing nothing to fix (#581).
  it('refuses a first switch-on that sends only secrets to a required part as needing a document (#581)', () => {
    const secretsOnly = gate(
      null,
      { schema: {}, required: true, householdSecrets: [requiredSecret('token')] },
      'household',
      CONFORMING_SERVER_DOCUMENT,
      { householdSecrets: ['token'] },
    );

    expect(secretsOnly).toThrow(
      expect.objectContaining({ constructor: PluginUnitConfigRequiredError, issues: [], documentRequired: true }),
    );
  });

  it('marks a refusal of settings that do not fit as not about a missing document (#581)', () => {
    expect(gate(null, { required: false })).toThrow(
      expect.objectContaining({ constructor: PluginUnitConfigRequiredError, documentRequired: false }),
    );
  });

  it('refuses a first switch-on when {} fails the schema, whether or not the manifest requires settings (#1151)', () => {
    // The unit would hold `{}`, which the read calls needs_configuration, so
    // switching it on would put it straight into a state it cannot serve in.
    expect(gate(null, { required: false })).toThrow(violations('required'));
    // A first switch-on the manifest requires settings for is refused with
    // no violations, ahead of the ones `{}` would have.
    expect(gate(null, { required: true })).toThrow(
      expect.objectContaining({ constructor: PluginUnitConfigRequiredError, issues: [] }),
    );
  });

  it('accepts a first switch-on with no document when {} conforms and none is required (#1151)', () => {
    expect(gate(null, { schema: { type: 'object', properties: { webhookUrl: { type: 'string' } } } })).not.toThrow();
    expect(gate(null, { schema: {} })).not.toThrow();
  });

  it('refuses a retained document the schema rejects, whether or not settings are required (#1151)', () => {
    const retained = makeHouseholdRow({ config: { webhookUrl: 42 } });

    expect(gate(retained, { required: false })).toThrow(violations('type'));
    expect(gate(retained, { required: true })).toThrow(violations('type'));
    expect(gate(makeHouseholdRow({ config: {} }))).toThrow(violations('required'));
  });

  it('refuses a retained document that is not an object, however permissive the schema (#369, #1151)', () => {
    const notAnObject = (config: unknown) => makeHouseholdRow({ config: config as Prisma.JsonValue });

    for (const config of [[], null, 'text', 7]) {
      expect(gate(notAnObject(config), { schema: {} })).toThrow(
        expect.objectContaining({
          constructor: PluginUnitConfigRequiredError,
          issues: [expect.objectContaining({ keyword: 'type', message: 'the stored settings are not a JSON object' })],
        }),
      );
    }
  });

  it('accepts a retained document that conforms (#369)', () => {
    const retained = makeHouseholdRow({ config: { webhookUrl: 'https://retained.test' } });

    expect(gate(retained)).not.toThrow();
    expect(gate(retained, { required: true })).not.toThrow();
  });

  it('refuses a first switch-on under a schema that cannot be used as unusable, not as needing configuration (#1151)', () => {
    // The read calls the unit `unavailable`, which outranks
    // needs_configuration, and no document the admin supplies would cure it.
    const switchOn = gate(null, { schema: unusableSchema, required: true });

    expect(switchOn).toThrow(PluginConfigSchemaUnusableError);
    expect(switchOn).not.toThrow(PluginUnitConfigRequiredError);
    expect(switchOn).not.toThrow(PluginServerSettingsRequiredError);
  });

  describe('the settings parts (#581)', () => {
    it("judges the household's document by the household part, never by the server's", () => {
      const parts: ActiveConfig = {
        serverSchema: { type: 'object', required: ['region'], properties: { region: { type: 'string' } } },
        schema: requiringSchema,
      };
      const serverDocument = { region: 'eu' };

      expect(
        gate(makeHouseholdRow({ config: { webhookUrl: 'https://x.test' } }), parts, 'household', serverDocument),
      ).not.toThrow();
      // The server's document would pass the server part; the household's part requires webhookUrl.
      expect(gate(makeHouseholdRow({ config: serverDocument }), parts, 'household', serverDocument)).toThrow(
        violations('required'),
      );
    });

    it("refuses a household part's unusable schema as unusable once the server's settings are admitted", () => {
      const switchOn = gate(makeHouseholdRow({ config: {} }), { schema: unusableSchema });

      expect(switchOn).toThrow(
        expect.objectContaining({ constructor: PluginConfigSchemaUnusableError, slug: 'acme.demo-sink' }),
      );
      expect(switchOn).not.toThrow(PluginServerSettingsRequiredError);
    });

    it('lets a switch-on that sends no settings through when the manifest has no household part: there is nothing to judge', () => {
      const validate = jest.spyOn(configSchema, 'validate');

      for (const existing of [
        null,
        makeHouseholdRow({ config: null }),
        makeHouseholdRow({ config: { anything: 42 } }),
      ]) {
        expect(gate(existing, { noHouseholdPart: true })).not.toThrow();
      }

      // Only the server's document was judged.
      expect(validate.mock.calls.every(([input]) => input.config === CONFORMING_SERVER_DOCUMENT)).toBe(true);
    });
  });

  describe('plugin secrets (#581)', () => {
    const withApiKey: ActiveConfig = { householdSecrets: [requiredSecret('apiKey')] };

    it('the switch-on gate lists a missing required secret beside schema violations (#581)', () => {
      const retained = makeHouseholdRow({ config: { webhookUrl: 42 } });

      expect(gate(retained, withApiKey)).toThrow(
        expect.objectContaining({
          constructor: PluginUnitConfigRequiredError,
          issues: [
            expect.objectContaining({ keyword: 'type', path: '/webhookUrl' }),
            expect.objectContaining({ keyword: 'secret-required', path: 'secrets.apiKey' }),
          ],
        }),
      );
    });

    it('a household missing a required household secret needs configuration (#581)', () => {
      const conforming = makeHouseholdRow({ config: { webhookUrl: 'https://retained.test' } });

      expect(gate(conforming, withApiKey)).toThrow(
        expect.objectContaining({
          constructor: PluginUnitConfigRequiredError,
          issues: [expect.objectContaining({ keyword: 'secret-required', path: 'secrets.apiKey' })],
        }),
      );
      // The server's names are no answer for the household's.
      expect(gate(conforming, withApiKey, 'household', {}, { serverSecrets: ['apiKey'] })).toThrow(
        PluginUnitConfigRequiredError,
      );
      expect(gate(conforming, withApiKey, 'household', {}, { householdSecrets: ['apiKey'] })).not.toThrow();
    });

    it('judges a document the switch-on sends with the secrets the household holds (#581)', () => {
      const supplied = { webhookUrl: 'https://sent.test' };

      // A document sent is no cure for a missing secret, and a first
      // switch-on that sends one is not refused for sending none.
      expect(gate(null, { ...withApiKey, required: true }, 'household', {}, { supplied })).toThrow(
        expect.objectContaining({
          constructor: PluginUnitConfigRequiredError,
          issues: [expect.objectContaining({ keyword: 'secret-required', path: 'secrets.apiKey' })],
        }),
      );
      expect(
        gate(null, { ...withApiKey, required: true }, 'household', {}, { supplied, householdSecrets: ['apiKey'] }),
      ).not.toThrow();
      // The document sent is judged, not the one it replaces.
      expect(
        gate(
          makeHouseholdRow({ config: { webhookUrl: 42 } }),
          withApiKey,
          'household',
          {},
          {
            supplied,
            householdSecrets: ['apiKey'],
          },
        ),
      ).not.toThrow();
    });

    it('refuses a switch-on while a required server secret is not set, before the household is judged (#581)', () => {
      const parts: ActiveConfig = { ...withApiKey, serverSecrets: [requiredSecret('token')] };
      const conforming = makeHouseholdRow({ config: { webhookUrl: 'https://retained.test' } });

      expect(gate(conforming, parts)).toThrow(
        expect.objectContaining({ constructor: PluginServerSettingsRequiredError, pluginSlug: 'acme.demo-sink' }),
      );
      expect(gate(conforming, parts, 'household', {}, { serverSecrets: ['token'] })).toThrow(
        PluginUnitConfigRequiredError,
      );
      expect(
        gate(conforming, parts, 'household', {}, { serverSecrets: ['token'], householdSecrets: ['apiKey'] }),
      ).not.toThrow();
    });
  });

  it("refuses a manifest with no household surface as a scope refusal, without judging the household's document (#1151, #697)", () => {
    // The rule reads such a unit `unavailable` before it looks at the
    // household's document. It judges the server's first (#697), and the
    // schema here cannot be used, so no document is validated at all.
    const validate = jest.spyOn(configSchema, 'validate');

    for (const existing of [null, makeHouseholdRow({ enabled: true, config: { webhookUrl: 42 } })]) {
      expect(gate(existing, { serverSchema: unusableSchema }, 'server')).toThrow(
        expect.objectContaining({ constructor: PluginUnitScopeError, pluginSlug: 'acme.demo-sink', scope: 'server' }),
      );
    }

    expect(validate).not.toHaveBeenCalled();
  });

  /**
   * The rule judges the server's document (`Plugin.config`) for every unit,
   * by the `server` part, and reads every household unit `unavailable` while
   * that part's schema rejects it (#697, #581). A switch-on would leave the
   * unit switched on in that state, so the gate refuses it, third in order:
   * after the scope and an unusable schema, which outrank it as they do in the
   * read, and before anything about the household's own document.
   */
  describe("the server's settings (#697)", () => {
    /** `requiringSchema` requires webhookUrl, so `{}` is a server document it rejects. */
    const REJECTED_SERVER_DOCUMENT = {};
    const serverRequiring: ActiveConfig = { serverSchema: requiringSchema };

    const serverRefusal = expect.objectContaining({
      constructor: PluginServerSettingsRequiredError,
      pluginSlug: 'acme.demo-sink',
    });

    it('refuses a switch-on while the server document fails, before the household document is judged (#697)', () => {
      const validate = jest.spyOn(configSchema, 'validate');

      for (const existing of [
        null,
        makeHouseholdRow({ config: { webhookUrl: 'https://retained.test' } }),
        makeHouseholdRow({ enabled: true, config: { webhookUrl: 42 } }),
      ]) {
        for (const required of [false, true]) {
          expect(gate(existing, { ...serverRequiring, required }, 'household', REJECTED_SERVER_DOCUMENT)).toThrow(
            serverRefusal,
          );
        }
      }

      // Only the server's document was judged.
      expect(validate.mock.calls.every(([input]) => input.config === REJECTED_SERVER_DOCUMENT)).toBe(true);
    });

    it('refuses a server document that is not an object, however permissive the schema (#697)', () => {
      for (const serverConfig of [[], null, 'text', 7]) {
        expect(gate(null, { schema: {}, serverSchema: {} }, 'household', serverConfig as Prisma.JsonValue)).toThrow(
          serverRefusal,
        );
      }
    });

    it('refuses a manifest with no household surface as a scope refusal first (#697)', () => {
      expect(gate(null, serverRequiring, 'server', REJECTED_SERVER_DOCUMENT)).toThrow(
        expect.objectContaining({ constructor: PluginUnitScopeError }),
      );
    });

    it('refuses a server part schema that cannot be used as unusable, not as server settings required (#697)', () => {
      const switchOn = gate(null, { serverSchema: unusableSchema }, 'household', REJECTED_SERVER_DOCUMENT);

      expect(switchOn).toThrow(PluginConfigSchemaUnusableError);
      expect(switchOn).not.toThrow(PluginServerSettingsRequiredError);
    });

    it('lets the household document decide once the server document conforms (#697)', () => {
      const retained = makeHouseholdRow({ config: { webhookUrl: 42 } });

      expect(gate(retained, serverRequiring, 'household', { webhookUrl: 'https://fixed.test' })).toThrow(
        violations('type'),
      );
      expect(gate(makeHouseholdRow({ config: { webhookUrl: 'https://retained.test' } }))).not.toThrow();
    });
  });

  /**
   * The read works a household unit's dormancy out from the document it holds
   * through `judgeSettings`; this gate asks the same rule whether a switch-on
   * may leave the unit holding that document. The table pins that the two
   * cannot disagree about one document: a switch-on must never put a unit
   * straight into needs_configuration, nor refuse one the read would serve.
   * Run under a permissive schema as well, where a stored JSON `null` is the
   * document a gate reading `null` as `{}` would let through, and under a
   * schema that cannot be used, which the read calls `unavailable` whatever
   * the document is: no configuration cures that, so the gate must never ask
   * for one.
   */
  describe('refuses exactly the documents the rule reads as needs_configuration (#1151)', () => {
    const schemas: readonly [string, Record<string, unknown>][] = [
      ['a schema that requires a field', requiringSchema],
      ['the permissive schema {}', {}],
      ['a schema that cannot be used', unusableSchema],
    ];
    const documents: readonly [string, unknown][] = [
      ['{}', {}],
      ['{ webhookUrl: 42 }', { webhookUrl: 42 }],
      ["{ webhookUrl: 'https://x.test' }", { webhookUrl: 'https://x.test' }],
      ['[]', []],
      ['null', null],
    ];
    const cases = schemas.flatMap(([schemaName, schema]) =>
      documents.map(([documentName, document]) => [schemaName, documentName, schema, document] as const),
    );

    it.each(cases)('under %s, holding %s', (_schemaName, _documentName, schema, document) => {
      const verdict = activeManifestOf(validatedWith({ schema }), configSchema).judgeSettings('household', {
        document,
        secrets: new Set<string>(),
      });
      const retained = makeHouseholdRow({ enabled: true, config: document as Prisma.JsonValue });
      const switchOn = gate(retained, { schema, required: false });

      if (schema === unusableSchema) {
        expect(verdict).toBe('schema-unusable');
      }

      if (verdict === 'rejected') {
        expect(switchOn).toThrow(PluginUnitConfigRequiredError);
      } else if (verdict === 'schema-unusable') {
        expect(switchOn).toThrow(PluginConfigSchemaUnusableError);
        expect(switchOn).not.toThrow(PluginUnitConfigRequiredError);
      } else {
        expect(verdict).toBe('conforms');
        expect(switchOn).not.toThrow();
      }
    });
  });

  /**
   * A user's own settings (#228): the gate a user's switch-on asks, by the
   * `user` part, in the household's order with no surface to check, since a
   * user's unit is a surface at every plugin scope (#225).
   */
  describe("a user's settings (#228)", () => {
    const makeUserRow = (overrides: Partial<UserPlugin> = {}): UserPlugin => ({
      id: 'up-1',
      userId: 'user-1',
      pluginId: 'plugin-1',
      enabled: false,
      config: {},
      createdAt: new Date(0),
      updatedAt: new Date(0),
      ...overrides,
    });

    interface UserHeld {
      readonly serverSecrets?: readonly string[];
      readonly supplied?: Record<string, unknown>;
      readonly userSecrets?: readonly string[];
    }

    const userGate =
      (
        existing: UserPlugin | null,
        activeConfig: ActiveConfig,
        scope: 'household' | 'server' = 'household',
        held: UserHeld = {},
        serverConfig: Prisma.JsonValue = CONFORMING_SERVER_DOCUMENT,
      ) =>
      () =>
        assertHeldSettingsSatisfyGate(
          configSchema,
          validatedWith(activeConfig, scope),
          'user',
          { existing, secrets: new Set(held.userSecrets), supplied: held.supplied },
          serverConfig,
          new Set(held.serverSecrets),
        );

    it('refuses a first switch-on with no document when the user part is required, and secrets do not stand in (#228)', () => {
      const required: ActiveConfig = {
        user: { schema: {}, required: true, secrets: [requiredSecret('personalToken')] },
      };
      const documentRequired = expect.objectContaining({
        constructor: PluginUnitConfigRequiredError,
        issues: [],
        documentRequired: true,
      });

      expect(userGate(null, required)).toThrow(documentRequired);
      expect(userGate(null, required, 'household', { userSecrets: ['personalToken'] })).toThrow(documentRequired);
      expect(
        userGate(null, required, 'household', { userSecrets: ['personalToken'], supplied: { digestDay: 'monday' } }),
      ).not.toThrow();
      // A user who holds a unit enablement already holds a document.
      expect(userGate(makeUserRow(), required, 'household', { userSecrets: ['personalToken'] })).not.toThrow();
    });

    it("judges the user's document by the user part, never by the household's (#228)", () => {
      const parts: ActiveConfig = { schema: {}, user: { schema: requiringSchema } };

      expect(userGate(makeUserRow({ config: { webhookUrl: 42 } }), parts)).toThrow(violations('type'));
      expect(userGate(null, parts)).toThrow(violations('required'));
      expect(userGate(makeUserRow({ config: { webhookUrl: 'https://x.test' } }), parts)).not.toThrow();
    });

    it("lists a missing required user secret beside the schema violations, and no other unit's names stand in (#228)", () => {
      const parts: ActiveConfig = {
        householdSecrets: [requiredSecret('personalToken')],
        user: { secrets: [requiredSecret('personalToken')] },
      };
      const retained = makeUserRow({ config: { webhookUrl: 42 } });

      expect(userGate(retained, parts)).toThrow(
        expect.objectContaining({
          constructor: PluginUnitConfigRequiredError,
          issues: [
            expect.objectContaining({ keyword: 'type', path: '/webhookUrl' }),
            expect.objectContaining({ keyword: 'secret-required', path: 'secrets.personalToken' }),
          ],
        }),
      );
      const conforming = makeUserRow({ config: { webhookUrl: 'https://x.test' } });
      expect(userGate(conforming, parts, 'household', { serverSecrets: ['personalToken'] })).toThrow(
        PluginUnitConfigRequiredError,
      );
      expect(userGate(conforming, parts, 'household', { userSecrets: ['personalToken'] })).not.toThrow();
    });

    it('refuses an unusable user part schema as unusable, and the server settings first (#228, #697)', () => {
      expect(userGate(makeUserRow(), { user: { schema: unusableSchema } })).toThrow(PluginConfigSchemaUnusableError);
      expect(
        userGate(makeUserRow(), { serverSchema: requiringSchema, user: { schema: {} } }, 'household', {}, {}),
      ).toThrow(
        expect.objectContaining({ constructor: PluginServerSettingsRequiredError, pluginSlug: 'acme.demo-sink' }),
      );
    });

    it("judges a user's settings under a server-scope manifest, which a household could not switch on (#225, #228)", () => {
      const parts: ActiveConfig = { user: { schema: requiringSchema } };

      expect(userGate(makeUserRow({ config: { webhookUrl: 'https://x.test' } }), parts, 'server')).not.toThrow();
      expect(userGate(makeUserRow({ config: {} }), parts, 'server')).toThrow(violations('required'));
    });

    it('lets a switch-on that sends no settings through when the manifest has no user part (#228)', () => {
      expect(userGate(null, {})).not.toThrow();
      expect(userGate(makeUserRow({ config: { anything: 42 } }), {})).not.toThrow();
    });
  });
});
