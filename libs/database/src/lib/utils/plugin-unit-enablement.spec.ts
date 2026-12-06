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

  it('reads the user unit enablement by its compound key', async () => {
    db.userPlugin.findUnique.mockResolvedValue({ enabled: true });

    await expect(loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'User', userId: 'u-1' })).resolves.toEqual({
      anchored: true,
      enabled: true,
      retainedConfig: null,
    });
    expect(db.userPlugin.findUnique).toHaveBeenCalledWith({
      where: { userId_pluginId: { userId: 'u-1', pluginId: 'plg_1' } },
      select: { enabled: true },
    });
  });

  it('a missing unit enablement is not anchored and not enabled — it IS the unit participation', async () => {
    db.householdPlugin.findUnique.mockResolvedValue(null);

    await expect(
      loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'Household', householdId: 'hh-1' }),
    ).resolves.toEqual({ anchored: false, enabled: false, retainedConfig: {} });
  });

  it('a disabled unit enablement is still anchored (#1149)', async () => {
    db.userPlugin.findUnique.mockResolvedValue({ enabled: false });

    await expect(loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'User', userId: 'u-1' })).resolves.toEqual({
      anchored: true,
      enabled: false,
      retainedConfig: null,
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

    it('returns null for Server and User units, which hold no document of their own here (#697, #228)', async () => {
      db.userPlugin.findUnique.mockResolvedValue({ enabled: true });

      await expect(loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'Server' })).resolves.toEqual(
        expect.objectContaining({ retainedConfig: null }),
      );
      await expect(loadPluginUnitEnablement(client, 'plg_1', { scopeType: 'User', userId: 'u-1' })).resolves.toEqual(
        expect.objectContaining({ retainedConfig: null }),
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
    expect(derivePluginUnitDormancy({ manifest: null, scopeType: 'User', server, unit: null })).toBe('unavailable');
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

  it('a conforming server document leaves the household branch as it was (#1151)', () => {
    const server = holding({});
    const unit = holding({ webhookUrl: 'https://x.test' });
    const manifest = manifestJudging();

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Server', server, unit: null })).toBeNull();
    expect(derivePluginUnitDormancy({ manifest, scopeType: 'User', server, unit: null })).toBeNull();
    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Household', server, unit })).toBeNull();
    // The server's settings are judged first for every scope, by the server
    // part, then the household's own, by the household part (#581).
    expect(judged(manifest)).toEqual([
      ['server', server.document],
      ['server', server.document],
      ['server', server.document],
      ['household', unit.document],
    ]);
    expect(manifest.judgeSettings.mock.calls[3][1]).toBe(unit);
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
    expect(derivePluginUnitDormancy({ manifest, scopeType: 'User', server, unit: null })).toBe('unavailable');
  });

  it('an unusable schema makes every unit unavailable, the Server unit included (#697)', () => {
    const server = holding({});
    const manifest = manifestJudging(new Map([[server.document, 'schema-unusable']]));

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Server', server, unit: null })).toBe('unavailable');
    expect(derivePluginUnitDormancy({ manifest, scopeType: 'User', server, unit: null })).toBe('unavailable');
    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Household', server, unit: empty() })).toBe('unavailable');
  });

  it("the server's verdict wins over the household's: both rejected reads unavailable, not needs_configuration (#697)", () => {
    const server = holding({ apiBase: 42 });
    const unit = holding({ webhookUrl: 42 });
    const manifest = manifestJudging(
      new Map<unknown, PluginConfigVerdict>([
        [server.document, 'rejected'],
        [unit.document, 'rejected'],
      ]),
    );

    expect(derivePluginUnitDormancy({ manifest, scopeType: 'Household', server, unit })).toBe('unavailable');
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

    for (const scopeType of ['Server', 'User'] as const) {
      expect(() => derivePluginUnitDormancy({ manifest, scopeType, server, unit: null })).toThrow(RangeError);
    }

    expect(() => derivePluginUnitDormancy({ manifest, scopeType: 'Household', server, unit: empty() })).toThrow(
      RangeError,
    );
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

  /**
   * A manifest whose server part requires the secret `token` and whose
   * household part requires `apiKey`, judging as the runtime's
   * `judgeSettings` does: a part conforms only while its required secret is
   * among the names held (#581).
   */
  const manifestRequiringSecrets = (): JudgingManifest => ({
    requested: [],
    householdSurface: true,
    parts: { household: true, server: true, user: false },
    requiresSecrets: { household: true, server: true, user: false },
    judgeSettings: jest.fn<PluginConfigVerdict, [PluginSettingsPart, PluginHeldSettings]>((part, held) =>
      held.secrets.has(part === 'server' ? 'token' : 'apiKey') ? 'conforms' : 'rejected',
    ),
  });

  it('a Server unit missing a required secret needs configuration, and no unit is served (#581)', () => {
    const manifest = manifestRequiringSecrets();
    const household = { manifest, serverDocument: {}, householdDocument: {}, householdSecrets: new Set(['apiKey']) };

    expect(pluginUnitDormancyOf({ scopeType: 'Server', manifest, serverDocument: {}, serverSecrets: NONE })).toBe(
      'needs_configuration',
    );
    expect(pluginUnitDormancyOf({ scopeType: 'User', manifest, serverDocument: {}, serverSecrets: NONE })).toBe(
      'unavailable',
    );
    expect(pluginUnitDormancyOf({ scopeType: 'Household', ...household, serverSecrets: NONE })).toBe('unavailable');

    // Setting the secret is the whole cure: the documents are unchanged.
    const serverSecrets = new Set(['token']);

    expect(pluginUnitDormancyOf({ scopeType: 'Server', manifest, serverDocument: {}, serverSecrets })).toBeNull();
    expect(pluginUnitDormancyOf({ scopeType: 'User', manifest, serverDocument: {}, serverSecrets })).toBeNull();
    expect(pluginUnitDormancyOf({ scopeType: 'Household', ...household, serverSecrets })).toBeNull();
  });

  it('a household missing a required household secret needs configuration (#581)', () => {
    const manifest = manifestRequiringSecrets();
    const serverSecrets = new Set(['token']);
    const dormancyHolding = (householdSecrets: ReadonlySet<string>) =>
      pluginUnitDormancyOf({
        scopeType: 'Household',
        manifest,
        serverDocument: {},
        serverSecrets,
        householdDocument: {},
        householdSecrets,
      });

    expect(dormancyHolding(NONE)).toBe('needs_configuration');
    // The server's names never stand in for the household's own.
    expect(dormancyHolding(new Set(['token']))).toBe('needs_configuration');
    expect(dormancyHolding(new Set(['apiKey']))).toBeNull();
    expect(manifest.judgeSettings.mock.calls.at(-1)?.[1]).toEqual({ document: {}, secrets: new Set(['apiKey']) });
  });

  it("judges a Household unit's own document, a stored JSON null included, never reading it as absent (#697)", () => {
    const manifest = manifestRejecting(null);

    expect(
      pluginUnitDormancyOf({
        scopeType: 'Household',
        manifest,
        serverDocument: {},
        serverSecrets: NONE,
        householdDocument: null,
        householdSecrets: NONE,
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
    expect(pluginUnitDormancyOf({ scopeType: 'User', manifest, serverDocument, serverSecrets })).toBe('unavailable');
    expect(
      pluginUnitDormancyOf({
        scopeType: 'Household',
        manifest,
        serverDocument,
        serverSecrets,
        householdDocument: {},
        householdSecrets: NONE,
      }),
    ).toBe('unavailable');
  });

  it('ignores a household document passed for a Server or User unit, which hold none of their own (#697, #228)', () => {
    const householdDocument = { webhookUrl: 42 };
    const manifest = manifestRejecting(householdDocument);

    const ignored = { manifest, serverDocument: {}, serverSecrets: NONE, householdDocument };

    expect(pluginUnitDormancyOf({ scopeType: 'Server', ...ignored })).toBeNull();
    expect(pluginUnitDormancyOf({ scopeType: 'User', ...ignored })).toBeNull();
    expect(manifest.judgeSettings.mock.calls.map(([, held]) => held.document)).not.toContain(householdDocument);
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
        householdDocument: {},
        householdSecrets: NONE,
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
