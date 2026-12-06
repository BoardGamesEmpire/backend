import { PluginGrantScope } from '../client';
import type {
  PluginActiveManifest,
  PluginConfigVerdict,
  PluginHeldSettings,
  PluginSettingsPart,
} from './plugin-active-manifest-reader';
import {
  derivePluginUnitDormancy,
  isPluginServing,
  isPluginUnitServed,
  judgePluginUnitServed,
  loadPluginUnitEnablement,
  pluginUnitDormancyOf,
  retainedConfigOf,
} from './plugin-unit-enablement';

/** An active manifest whose judge a test can inspect. */
type JudgingManifest = PluginActiveManifest & {
  judgeSettings: jest.Mock<PluginConfigVerdict, [PluginSettingsPart, PluginHeldSettings]>;
};

describe('loadPluginUnitEnablement', () => {
  const db = {
    householdPlugin: { findUnique: jest.fn() },
    userPlugin: { findUnique: jest.fn() },
  };
  const client = db as unknown as Parameters<typeof loadPluginUnitEnablement>[0];

  afterEach(() => jest.clearAllMocks());

  it('Server units have no unit enablement and read anchored and enabled — no query', async () => {
    await expect(loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'Server' })).resolves.toEqual({
      anchored: true,
      enabled: true,
      retainedConfig: null,
    });
    expect(db.householdPlugin.findUnique).not.toHaveBeenCalled();
    expect(db.userPlugin.findUnique).not.toHaveBeenCalled();
  });

  it('reads the household unit enablement by its compound key, and no stored dormancy (#1151)', async () => {
    db.householdPlugin.findUnique.mockResolvedValue({ enabled: true, config: {} });

    await expect(
      loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'Household', householdId: 'hh-1' }),
    ).resolves.toEqual({ anchored: true, enabled: true, retainedConfig: {} });
    // Dormancy is worked out from the active manifest by derivePluginUnitDormancy, so nothing reads a stored one.
    expect(db.householdPlugin.findUnique).toHaveBeenCalledWith({
      where: { householdId_pluginId: { householdId: 'hh-1', pluginId: 'plg_1' } },
      select: { enabled: true, config: true },
    });
  });

  it("reads the user unit enablement by its compound key, with the user's own document (#228)", async () => {
    db.userPlugin.findUnique.mockResolvedValue({ enabled: true, config: { digestDay: 'monday' } });

    await expect(loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'User', userId: 'u-1' })).resolves.toEqual({
      anchored: true,
      enabled: true,
      retainedConfig: { digestDay: 'monday' },
    });
    expect(db.userPlugin.findUnique).toHaveBeenCalledWith({
      where: { userId_pluginId: { userId: 'u-1', pluginId: 'plg_1' } },
      select: { enabled: true, config: true },
    });
  });

  it('a missing unit enablement is not anchored and not enabled — it IS the unit participation', async () => {
    db.householdPlugin.findUnique.mockResolvedValue(null);

    await expect(
      loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'Household', householdId: 'hh-1' }),
    ).resolves.toEqual({ anchored: false, enabled: false, retainedConfig: {} });
  });

  it('a disabled unit enablement is still anchored (#1149)', async () => {
    db.userPlugin.findUnique.mockResolvedValue({ enabled: false, config: {} });

    await expect(loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'User', userId: 'u-1' })).resolves.toEqual({
      anchored: true,
      enabled: false,
      retainedConfig: {},
    });
  });

  it('fails loud on a scope type outside the union', async () => {
    await expect(loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'Galaxy' } as never)).rejects.toThrow(
      RangeError,
    );
  });

  describe('the document the dormancy rule judges (#1151)', () => {
    const household = { scopeType: 'Household', householdId: 'hh-1' } as const;

    it('returns a household unit enablement config as its retained config', async () => {
      db.householdPlugin.findUnique.mockResolvedValue({ enabled: true, config: { webhookUrl: 'https://x.test' } });

      await expect(loadPluginUnitEnablement(client, 'plg_1', household)).resolves.toEqual(
        expect.objectContaining({ retainedConfig: { webhookUrl: 'https://x.test' } }),
      );
      expect(db.householdPlugin.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ config: true }) }),
      );
    });

    it('returns a stored JSON null as itself, not as an empty document, so the rule can reject it', async () => {
      db.householdPlugin.findUnique.mockResolvedValue({ enabled: true, config: null });

      await expect(loadPluginUnitEnablement(client, 'plg_1', household)).resolves.toEqual(
        expect.objectContaining({ retainedConfig: null }),
      );
    });

    it('returns an empty document for a household with no unit enablement', async () => {
      db.householdPlugin.findUnique.mockResolvedValue(null);

      await expect(loadPluginUnitEnablement(client, 'plg_1', household)).resolves.toEqual(
        expect.objectContaining({ retainedConfig: {} }),
      );
    });

    it("returns null for the Server unit, whose document is the plugin's own (#697)", async () => {
      await expect(loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'Server' })).resolves.toEqual(
        expect.objectContaining({ retainedConfig: null }),
      );
    });

    // A user's document is judged by the user part as a household's is by
    // the household part, so it is read the same way (#228).
    it("returns a user unit enablement's config as stored, a JSON null included, and an empty document for a user with none (#228)", async () => {
      const user = { scopeType: 'User', userId: 'u-1' } as const;

      db.userPlugin.findUnique.mockResolvedValueOnce({ enabled: true, config: { digestDay: 'monday' } });
      await expect(loadPluginUnitEnablement(client, 'plg_1', user)).resolves.toEqual(
        expect.objectContaining({ retainedConfig: { digestDay: 'monday' } }),
      );

      db.userPlugin.findUnique.mockResolvedValueOnce({ enabled: true, config: null });
      await expect(loadPluginUnitEnablement(client, 'plg_1', user)).resolves.toEqual(
        expect.objectContaining({ retainedConfig: null }),
      );

      db.userPlugin.findUnique.mockResolvedValueOnce(null);
      await expect(loadPluginUnitEnablement(client, 'plg_1', user)).resolves.toEqual(
        expect.objectContaining({ retainedConfig: {} }),
      );
    });
  });
});

describe('retainedConfigOf (#1151)', () => {
  it('reads a household with no unit enablement as holding the empty document', () => {
    expect(retainedConfigOf(null)).toEqual({});
    expect(retainedConfigOf(undefined)).toEqual({});
  });

  it('returns a stored JSON null as itself, not as the empty document, so the rule can reject it', () => {
    expect(retainedConfigOf({ config: null })).toBeNull();
  });

  it('returns a stored document exactly as stored', () => {
    const config = { webhookUrl: 'https://x.test' };

    expect(retainedConfigOf({ config })).toBe(config);
    expect(retainedConfigOf({ config: [] })).toEqual([]);
  });
});

describe('derivePluginUnitDormancy (#1151, #697)', () => {
  const empty = (): PluginHeldSettings => ({ document: {}, secrets: new Set<string>() });

  /**
   * A manifest whose `judgeSettings` answers from a map keyed by document
   * identity, so one test can hold a rejected server document beside a
   * conforming household one. A document the map does not hold conforms.
   */
  const manifestJudging = (
    verdicts: ReadonlyMap<unknown, PluginConfigVerdict> = new Map(),
    householdSurface = true,
  ): JudgingManifest => ({
    requested: [],
    householdSurface,
    parts: { household: true, server: true, user: false },
    requiresSecrets: { household: false, server: false, user: false },
    judgeSettings: jest.fn<PluginConfigVerdict, [PluginSettingsPart, PluginHeldSettings]>(
      (_part, held) => verdicts.get(held.document) ?? 'conforms',
    ),
  });

  /** What the rule asked: each part it judged, with the document it judged there. */
  const judged = (manifest: JudgingManifest): [PluginSettingsPart, unknown][] =>
    manifest.judgeSettings.mock.calls.map(([part, held]) => [part, held.document]);

  const holding = (document: unknown): PluginHeldSettings => ({ document, secrets: new Set<string>() });

  it('reads unavailable for every unit when the stored manifest cannot be read (#1151, #697)', () => {
    const server = empty();

    expect(derivePluginUnitDormancy({ manifest: null, scopeType: 'Server', server, unit: null })).toBe('unavailable');
    expect(derivePluginUnitDormancy({ manifest: null, scopeType: 'User', server, unit: empty() })).toBe('unavailable');
    expect(derivePluginUnitDormancy({ manifest: null, scopeType: 'Household', server, unit: empty() })).toBe(
      'unavailable',
    );
  });

  it('reads unavailable for a household when the manifest has no household surface', () => {
    const server = empty();
    const manifest = manifestJudging(new Map(), false);

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Household', server, unit: empty() })).toBe('unavailable');
    // Only the server's document is judged: a server-scope plugin's schema is never compiled for a household's.
    expect(manifest.judgeSettings).toHaveBeenCalledTimes(1);
    expect(manifest.judgeSettings).toHaveBeenCalledWith('server', server);
  });

  it("reads unavailable for a household when its part's schema cannot be used (#581)", () => {
    const unit = holding({ webhookUrl: 'https://x.test' });
    const manifest = manifestJudging(new Map([[unit.document, 'schema-unusable']]));

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Household', server: empty(), unit })).toBe('unavailable');
  });

  it('reads needs_configuration for a household whose document the schema rejects', () => {
    const unit = holding({ webhookUrl: 42 });
    const manifest = manifestJudging(new Map([[unit.document, 'rejected']]));

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Household', server: empty(), unit })).toBe(
      'needs_configuration',
    );
    expect(manifest.judgeSettings).toHaveBeenCalledWith('household', unit);
  });

  it('reads null for a household whose document conforms', () => {
    expect(
      derivePluginUnitDormancy({
        manifest: manifestJudging(),
        scopeType: 'Household',
        server: empty(),
        unit: empty(),
      }),
    ).toBeNull();
  });

  it('a conforming server document leaves the household and user branches as they were (#1151, #228)', () => {
    const server = holding({});
    const unit = holding({ webhookUrl: 'https://x.test' });
    const user = holding({ digestDay: 'monday' });
    const manifest = manifestJudging();

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Server', server, unit: null })).toBeNull();
    expect(derivePluginUnitDormancy({ manifest, scopeType: 'User', server, unit: user })).toBeNull();
    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Household', server, unit })).toBeNull();
    // The server's settings are judged first for every scope, by the server
    // part, then the unit's own, by its own part (#581, #228).
    expect(judged(manifest)).toEqual([
      ['server', server.document],
      ['server', server.document],
      ['user', user.document],
      ['server', server.document],
      ['household', unit.document],
    ]);
    expect(manifest.judgeSettings.mock.calls[2][1]).toBe(user);
    expect(manifest.judgeSettings.mock.calls[4][1]).toBe(unit);
  });

  it('reads needs_configuration for a user whose document the user part rejects (#228)', () => {
    const unit = holding({ digestDay: 42 });
    const manifest = manifestJudging(new Map([[unit.document, 'rejected']]));

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'User', server: empty(), unit })).toBe(
      'needs_configuration',
    );
    expect(manifest.judgeSettings).toHaveBeenCalledWith('user', unit);
  });

  it("reads unavailable for a user when the user part's schema cannot be used (#228)", () => {
    const unit = holding({ digestDay: 'monday' });
    const manifest = manifestJudging(new Map([[unit.document, 'schema-unusable']]));

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'User', server: empty(), unit })).toBe('unavailable');
  });

  // A user's unit is a surface at every plugin scope (#225), so a manifest
  // with no household surface still judges the user's own settings.
  it("judges a user's document under a manifest with no household surface (#225, #228)", () => {
    const unit = holding({ digestDay: 42 });
    const manifest = manifestJudging(new Map([[unit.document, 'rejected']]), false);

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'User', server: empty(), unit })).toBe(
      'needs_configuration',
    );
  });

  it('a Server unit whose document the schema rejects needs configuration (#697)', () => {
    const server = holding({ apiBase: 42 });
    const manifest = manifestJudging(new Map([[server.document, 'rejected']]));

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Server', server, unit: null })).toBe('needs_configuration');
  });

  it('every household and user unit is unavailable while the server document is rejected (#697)', () => {
    const server = holding({ apiBase: 42 });
    const unit = holding({ webhookUrl: 'https://x.test' });
    const manifest = manifestJudging(new Map([[server.document, 'rejected']]));

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Household', server, unit })).toBe('unavailable');
    expect(derivePluginUnitDormancy({ manifest, scopeType: 'User', server, unit })).toBe('unavailable');
  });

  it('an unusable schema makes every unit unavailable, the Server unit included (#697)', () => {
    const server = holding({});
    const manifest = manifestJudging(new Map([[server.document, 'schema-unusable']]));

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Server', server, unit: null })).toBe('unavailable');
    expect(derivePluginUnitDormancy({ manifest, scopeType: 'User', server, unit: empty() })).toBe('unavailable');
    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Household', server, unit: empty() })).toBe('unavailable');
  });

  it("the server's verdict wins over the unit's own: both rejected reads unavailable, not needs_configuration (#697, #228)", () => {
    const server = holding({ apiBase: 42 });
    const unit = holding({ webhookUrl: 42 });
    const manifest = manifestJudging(
      new Map<unknown, PluginConfigVerdict>([
        [server.document, 'rejected'],
        [unit.document, 'rejected'],
      ]),
    );

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Household', server, unit })).toBe('unavailable');
    expect(derivePluginUnitDormancy({ manifest, scopeType: 'User', server, unit })).toBe('unavailable');
  });

  it('a household whose stored document is JSON null reads needs_configuration when the server conforms (#1151)', () => {
    const unit = holding(null);
    const manifest = manifestJudging(new Map([[unit.document, 'rejected']]));

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Household', server: empty(), unit })).toBe(
      'needs_configuration',
    );
  });

  it("fails loud on a verdict outside the union for the server's document, rather than read the unit as served (#697)", () => {
    const server = holding({});
    const manifest = manifestJudging(new Map([[server.document, 'maybe' as never]]));

    expect(() => derivePluginUnitDormancy({ manifest, scopeType: 'Server', server, unit: null })).toThrow(RangeError);

    for (const scopeType of ['Household', 'User'] as const) {
      expect(() => derivePluginUnitDormancy({ manifest, scopeType, server, unit: empty() })).toThrow(RangeError);
    }
  });

  it('fails loud on a scope type outside the union', () => {
    expect(() =>
      derivePluginUnitDormancy({
        manifest: manifestJudging(),
        scopeType: 'Galaxy' as never,
        server: empty(),
        unit: null,
      }),
    ).toThrow(RangeError);
  });
});

describe('pluginUnitDormancyOf (#697)', () => {
  /** A manifest that rejects the documents it is given and accepts every other. */
  const manifestRejecting = (...rejected: unknown[]): JudgingManifest => ({
    requested: [],
    householdSurface: true,
    parts: { household: true, server: true, user: false },
    requiresSecrets: { household: false, server: false, user: false },
    judgeSettings: jest.fn<PluginConfigVerdict, [PluginSettingsPart, PluginHeldSettings]>((_part, held) =>
      rejected.includes(held.document) ? 'rejected' : 'conforms',
    ),
  });

  /** No plugin secret set: what a caller passes for a part that requires none (#581). */
  const NONE: ReadonlySet<string> = new Set<string>();

  /** The secret each part of {@link manifestRequiringSecrets} requires. */
  const REQUIRED_SECRET: Readonly<Record<PluginSettingsPart, string>> = {
    household: 'apiKey',
    server: 'token',
    user: 'personalToken',
  };

  /**
   * A manifest whose server part requires the secret `token`, whose
   * household part requires `apiKey` and whose user part requires
   * `personalToken`, judging as the runtime's `judgeSettings` does: a part
   * conforms only while its required secret is among the names held (#581,
   * #228).
   */
  const manifestRequiringSecrets = (): JudgingManifest => ({
    requested: [],
    householdSurface: true,
    parts: { household: true, server: true, user: true },
    requiresSecrets: { household: true, server: true, user: true },
    judgeSettings: jest.fn<PluginConfigVerdict, [PluginSettingsPart, PluginHeldSettings]>((part, held) =>
      held.secrets.has(REQUIRED_SECRET[part]) ? 'conforms' : 'rejected',
    ),
  });

  /** A user's own settings that conform to {@link manifestRequiringSecrets}' user part. */
  const userHolding = { unitDocument: {}, unitSecrets: new Set(['personalToken']) };

  it('a Server unit missing a required secret needs configuration, and no unit is served (#581)', () => {
    const manifest = manifestRequiringSecrets();
    const household = { manifest, serverDocument: {}, unitDocument: {}, unitSecrets: new Set(['apiKey']) };

    expect(pluginUnitDormancyOf({ scopeType: 'Server', manifest, serverDocument: {}, serverSecrets: NONE })).toBe(
      'needs_configuration',
    );
    expect(
      pluginUnitDormancyOf({ scopeType: 'User', manifest, serverDocument: {}, serverSecrets: NONE, ...userHolding }),
    ).toBe('unavailable');
    expect(pluginUnitDormancyOf({ scopeType: 'Household', ...household, serverSecrets: NONE })).toBe('unavailable');

    // Setting the secret is the whole cure: the documents are unchanged.
    const serverSecrets = new Set(['token']);

    expect(pluginUnitDormancyOf({ scopeType: 'Server', manifest, serverDocument: {}, serverSecrets })).toBeNull();
    expect(
      pluginUnitDormancyOf({ scopeType: 'User', manifest, serverDocument: {}, serverSecrets, ...userHolding }),
    ).toBeNull();
    expect(pluginUnitDormancyOf({ scopeType: 'Household', ...household, serverSecrets })).toBeNull();
  });

  it('a household missing a required household secret needs configuration (#581)', () => {
    const manifest = manifestRequiringSecrets();
    const serverSecrets = new Set(['token']);
    const dormancyHolding = (unitSecrets: ReadonlySet<string>) =>
      pluginUnitDormancyOf({
        scopeType: 'Household',
        manifest,
        serverDocument: {},
        serverSecrets,
        unitDocument: {},
        unitSecrets,
      });

    expect(dormancyHolding(NONE)).toBe('needs_configuration');
    // The server's names never stand in for the household's own.
    expect(dormancyHolding(new Set(['token']))).toBe('needs_configuration');
    expect(dormancyHolding(new Set(['apiKey']))).toBeNull();
    expect(manifest.judgeSettings.mock.calls.at(-1)?.[1]).toEqual({ document: {}, secrets: new Set(['apiKey']) });
  });

  it("a user missing a required user secret needs configuration: the server's names never stand in (#228)", () => {
    const manifest = manifestRequiringSecrets();
    const serverSecrets = new Set(['token']);
    const dormancyHolding = (unitSecrets: ReadonlySet<string>) =>
      pluginUnitDormancyOf({
        scopeType: 'User',
        manifest,
        serverDocument: {},
        serverSecrets,
        unitDocument: {},
        unitSecrets,
      });

    expect(dormancyHolding(NONE)).toBe('needs_configuration');
    // A household's required secret is not the user's.
    expect(dormancyHolding(new Set(['token', 'apiKey']))).toBe('needs_configuration');
    expect(dormancyHolding(new Set(['personalToken']))).toBeNull();
    expect(manifest.judgeSettings.mock.calls.at(-1)).toEqual([
      'user',
      { document: {}, secrets: new Set(['personalToken']) },
    ]);
  });

  it("picks the unit's settings part from its scope type: the same names judge a household by the household part (#228)", () => {
    const manifest = manifestRequiringSecrets();
    const held = { manifest, serverDocument: {}, serverSecrets: new Set(['token']), unitDocument: {} };

    expect(pluginUnitDormancyOf({ scopeType: 'Household', ...held, unitSecrets: new Set(['personalToken']) })).toBe(
      'needs_configuration',
    );
    expect(manifest.judgeSettings.mock.calls.at(-1)?.[0]).toBe('household');
    expect(pluginUnitDormancyOf({ scopeType: 'User', ...held, unitSecrets: new Set(['personalToken']) })).toBeNull();
    expect(manifest.judgeSettings.mock.calls.at(-1)?.[0]).toBe('user');
  });

  it("judges a User unit's own document, a stored JSON null included, never reading it as absent (#228)", () => {
    const manifest = manifestRejecting(null);

    expect(
      pluginUnitDormancyOf({
        scopeType: 'User',
        manifest,
        serverDocument: {},
        serverSecrets: NONE,
        unitDocument: null,
        unitSecrets: NONE,
      }),
    ).toBe('needs_configuration');
    expect(manifest.judgeSettings.mock.calls.map(([part, held]) => [part, held.document])).toEqual([
      ['server', {}],
      ['user', null],
    ]);
  });

  it("judges a Household unit's own document, a stored JSON null included, never reading it as absent (#697)", () => {
    const manifest = manifestRejecting(null);

    expect(
      pluginUnitDormancyOf({
        scopeType: 'Household',
        manifest,
        serverDocument: {},
        serverSecrets: NONE,
        unitDocument: null,
        unitSecrets: NONE,
      }),
    ).toBe('needs_configuration');
    expect(manifest.judgeSettings.mock.calls.map(([part, held]) => [part, held.document])).toEqual([
      ['server', {}],
      ['household', null],
    ]);
  });

  it('judges the server document for every scope (#697)', () => {
    const serverDocument = { apiBase: 42 };
    const manifest = manifestRejecting(serverDocument);

    const serverSecrets = NONE;

    expect(pluginUnitDormancyOf({ scopeType: 'Server', manifest, serverDocument, serverSecrets })).toBe(
      'needs_configuration',
    );
    expect(
      pluginUnitDormancyOf({
        scopeType: 'User',
        manifest,
        serverDocument,
        serverSecrets,
        unitDocument: {},
        unitSecrets: NONE,
      }),
    ).toBe('unavailable');
    expect(
      pluginUnitDormancyOf({
        scopeType: 'Household',
        manifest,
        serverDocument,
        serverSecrets,
        unitDocument: {},
        unitSecrets: NONE,
      }),
    ).toBe('unavailable');
  });

  // A caller holding any scope type passes the unit document it read, and
  // the Server unit, whose settings are the server's, judges none (#697,
  // #228).
  it('the Server unit ignores a unit document and secret names passed beside its own (#697, #228)', () => {
    const unitDocument = { webhookUrl: 42 };
    const manifest = manifestRejecting(unitDocument);

    expect(
      pluginUnitDormancyOf({
        scopeType: 'Server',
        manifest,
        serverDocument: {},
        serverSecrets: NONE,
        unitDocument,
        unitSecrets: NONE,
      }),
    ).toBeNull();
    expect(manifest.judgeSettings.mock.calls.map(([part, held]) => [part, held.document])).toEqual([['server', {}]]);
  });

  it('reads unavailable for every unit when the stored manifest cannot be read (#1151)', () => {
    expect(pluginUnitDormancyOf({ scopeType: 'Server', manifest: null, serverDocument: {}, serverSecrets: NONE })).toBe(
      'unavailable',
    );
    expect(
      pluginUnitDormancyOf({
        scopeType: 'Household',
        manifest: null,
        serverDocument: {},
        serverSecrets: NONE,
        unitDocument: {},
        unitSecrets: NONE,
      }),
    ).toBe('unavailable');
  });

  it('fails loud on a scope type outside the union (#697)', () => {
    expect(() =>
      pluginUnitDormancyOf({
        scopeType: 'Galaxy' as never,
        manifest: manifestRejecting(),
        serverDocument: {},
        serverSecrets: NONE,
      }),
    ).toThrow(RangeError);
  });
});

describe('judgePluginUnitServed (#225, #581, #228)', () => {
  const findMany = jest.fn();
  const db = { pluginSecret: { findMany } } as unknown as Parameters<typeof judgePluginUnitServed>[0];
  const USER = { scopeType: 'User', userId: 'user-1' } as const;
  const plugin = { id: 'plg_1', enabled: true, uninstalledAt: null, config: {} };
  const switchedOn = { anchored: true, enabled: true, retainedConfig: {} };

  /** A manifest whose user part, and only it, requires the secret `personalToken` when `requires` says so. */
  const manifestRequiringUserSecret = (requires: boolean): JudgingManifest => ({
    requested: [],
    householdSurface: true,
    parts: { household: true, server: true, user: true },
    requiresSecrets: { household: false, server: false, user: requires },
    judgeSettings: jest.fn<PluginConfigVerdict, [PluginSettingsPart, PluginHeldSettings]>((part, held) =>
      part === 'user' && requires && !held.secrets.has('personalToken') ? 'rejected' : 'conforms',
    ),
  });

  beforeEach(() => {
    findMany.mockReset();
    findMany.mockResolvedValue([]);
  });

  it('serves a switched-on unit of an enabled plugin whose settings conform, reading no secrets where none is required (#581)', async () => {
    const manifest = manifestRequiringUserSecret(false);

    await expect(judgePluginUnitServed(db, { manifest, plugin, unit: USER, unitEnablement: switchedOn })).resolves.toBe(
      true,
    );
    expect(findMany).not.toHaveBeenCalled();
  });

  it('serves nothing, and reads nothing, for a plugin switched off or uninstalled or a unit switched off (#225)', async () => {
    // Settings that conform, so the switches alone refuse.
    const manifest = manifestRequiringUserSecret(false);
    const judge = (input: Partial<Parameters<typeof judgePluginUnitServed>[1]>) =>
      judgePluginUnitServed(db, { manifest, plugin, unit: USER, unitEnablement: switchedOn, ...input });

    await expect(judge({ plugin: { ...plugin, enabled: false } })).resolves.toBe(false);
    await expect(judge({ plugin: { ...plugin, uninstalledAt: new Date('2026-12-01T00:00:00.000Z') } })).resolves.toBe(
      false,
    );
    await expect(judge({ unitEnablement: { ...switchedOn, enabled: false } })).resolves.toBe(false);
    expect(findMany).not.toHaveBeenCalled();
    expect(manifest.judgeSettings).not.toHaveBeenCalled();
  });

  it("judges the user's own secret names by the user part: a required one not set serves nothing (#228)", async () => {
    const manifest = manifestRequiringUserSecret(true);
    const judge = () => judgePluginUnitServed(db, { manifest, plugin, unit: USER, unitEnablement: switchedOn });

    await expect(judge()).resolves.toBe(false);

    findMany.mockResolvedValue([
      { pluginId: 'plg_1', scopeType: PluginGrantScope.User, scopeId: 'user-1', name: 'personalToken' },
    ]);

    await expect(judge()).resolves.toBe(true);
    expect(manifest.judgeSettings).toHaveBeenLastCalledWith('user', {
      document: {},
      secrets: new Set(['personalToken']),
    });
  });

  it('serves nothing when the stored manifest cannot be read (#1151)', async () => {
    await expect(
      judgePluginUnitServed(db, { manifest: null, plugin, unit: USER, unitEnablement: switchedOn }),
    ).resolves.toBe(false);
  });
});

describe('the serving predicate (#772)', () => {
  // The plugin ability read and the permission catalog's consent count share
  // these, so the two cannot disagree on what serves.
  it('serves a plugin that is enabled and not uninstalled, and no other', () => {
    expect(isPluginServing({ enabled: true, uninstalledAt: null })).toBe(true);
    expect(isPluginServing({ enabled: false, uninstalledAt: null })).toBe(false);
    expect(isPluginServing({ enabled: true, uninstalledAt: new Date('2026-11-01T00:00:00.000Z') })).toBe(false);
  });

  it('serves a unit that is switched on and that the dormancy rule finds no dormancy in, and no other (#1151)', () => {
    expect(isPluginUnitServed({ enabled: true }, null)).toBe(true);
    expect(isPluginUnitServed({ enabled: false }, null)).toBe(false);
    expect(isPluginUnitServed({ enabled: true }, 'unavailable')).toBe(false);
    expect(isPluginUnitServed({ enabled: true }, 'needs_configuration')).toBe(false);
  });
});
