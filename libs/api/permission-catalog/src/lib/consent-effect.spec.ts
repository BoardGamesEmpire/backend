import type { PluginHeldSettings, PluginSettingsPart, Prisma } from '@bge/database';
import { Action, PluginGrantScope, PluginGrantStatus, ResourceType, RiskLevel } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import type { ConsentDecision, ConsentEffectColumns } from './consent-effect';
import { countConsentDecisionsLost, loadConsentDecisionsInForce } from './consent-effect';

/** A permission on events bound to the consenting household, as a plugin's household consent needs (#591). */
const householdBound = (overrides: Partial<ConsentEffectColumns> = {}): ConsentEffectColumns => ({
  slug: 'update:event:plugin-fixture',
  action: Action.update,
  subject: ResourceType.Event,
  fields: [],
  inverted: false,
  conditions: { householdId: '{{ unit.householdId }}' },
  riskLevel: RiskLevel.Medium,
  retiredAt: null,
  ...overrides,
});

const decision = (
  scopeType: PluginGrantScope,
  decidedRiskLevel: RiskLevel,
  status: PluginGrantStatus = PluginGrantStatus.Granted,
): ConsentDecision => ({ scopeType, decidedRiskLevel, status });

describe('countConsentDecisionsLost (#772)', () => {
  it('counts a decision decided at Medium when the risk level rises to High, and not one decided at High', () => {
    const before = householdBound({ riskLevel: RiskLevel.Medium });
    const after = householdBound({ riskLevel: RiskLevel.High });

    expect(
      countConsentDecisionsLost(before, after, [
        decision(PluginGrantScope.Server, RiskLevel.Medium),
        decision(PluginGrantScope.Household, RiskLevel.Medium),
        decision(PluginGrantScope.Household, RiskLevel.High),
      ]),
    ).toBe(2);
  });

  it("counts a household decision, not a server one, when the condition stops naming the household's own id", () => {
    const before = householdBound();
    // The role pass's household, which no plugin unit supplies: nothing binds the
    // consenting household any more, but server consent is server-wide anyway.
    const after = householdBound({ conditions: { householdId: '{{ householdId }}' } });

    expect(
      countConsentDecisionsLost(before, after, [
        decision(PluginGrantScope.Household, RiskLevel.Medium),
        decision(PluginGrantScope.Server, RiskLevel.Medium),
      ]),
    ).toBe(1);
  });

  // A decision on one of these confers nothing before the edit either, so the
  // edit takes nothing from the plugin (#1206).
  it.each([
    ['an attendance-only type', { slug: 'read:event_chat_message', subject: ResourceType.EventChatMessage }],
    ['play notes', { slug: 'read:play_note:people', subject: ResourceType.PlayNote }],
    ['plugin administration', { slug: 'manage:plugin', action: Action.manage, subject: ResourceType.Plugin }],
  ] as const)('counts none for a permission on %s, whose decisions never conferred (#1206)', (_label, rule) => {
    const before = householdBound({ ...rule, conditions: null, riskLevel: RiskLevel.Medium });
    const after = householdBound({ ...rule, conditions: null, riskLevel: RiskLevel.High });

    expect(countConsentDecisionsLost(before, after, [decision(PluginGrantScope.Server, RiskLevel.Medium)])).toBe(0);
  });

  it('counts none when the risk level is lowered', () => {
    const before = householdBound({ riskLevel: RiskLevel.High });
    const after = householdBound({ riskLevel: RiskLevel.Medium });

    expect(
      countConsentDecisionsLost(before, after, [
        decision(PluginGrantScope.Household, RiskLevel.Medium),
        decision(PluginGrantScope.Server, RiskLevel.High),
      ]),
    ).toBe(0);
  });

  it('never counts a denial, which conferred nothing to lose', () => {
    expect(
      countConsentDecisionsLost(householdBound(), householdBound({ riskLevel: RiskLevel.Critical }), [
        decision(PluginGrantScope.Server, RiskLevel.Low, PluginGrantStatus.Denied),
      ]),
    ).toBe(0);
  });

  it('counts every conferring decision when the permission is retired, since a retired permission confers nothing', () => {
    const after = householdBound({ retiredAt: new Date('2026-11-08T00:00:00.000Z') });

    expect(
      countConsentDecisionsLost(householdBound(), after, [
        decision(PluginGrantScope.Server, RiskLevel.Medium),
        decision(PluginGrantScope.Household, RiskLevel.Medium),
        // Already short of the risk level, so it was conferring nothing before.
        decision(PluginGrantScope.Household, RiskLevel.Low),
      ]),
    ).toBe(2);
  });

  it('counts none when a retired permission is revived', () => {
    const before = householdBound({ retiredAt: new Date('2026-11-08T00:00:00.000Z') });

    expect(
      countConsentDecisionsLost(before, householdBound(), [decision(PluginGrantScope.Household, RiskLevel.Medium)]),
    ).toBe(0);
  });
});

/**
 * Which stored decisions are in force today, by the rules the plugin ability
 * read applies before it looks at the permission (#772): the plugin served,
 * the unit served, the active manifest requesting it.
 */
describe('loadConsentDecisionsInForce (#772)', () => {
  const SLUG = 'read:game:public';
  let db: MockDatabaseService;
  const reader = { read: jest.fn() };

  const stored = (overrides: Record<string, unknown> = {}) => ({
    pluginId: 'plugin-1',
    scopeType: PluginGrantScope.Server,
    scopeId: '',
    decidedRiskLevel: RiskLevel.Low,
    status: PluginGrantStatus.Granted,
    plugin: {
      slug: 'tabletop-sync',
      version: '1.0.0',
      manifestJson: {},
      enabled: true,
      uninstalledAt: null,
      config: {},
    },
    ...overrides,
  });

  const requestedAt = (...scopes: PluginGrantScope[]) => ({
    valid: true,
    manifest: {
      requested: scopes.map((scopeType) => ({ slug: SLUG, scopeType })),
      householdSurface: true,
      judgeSettings: () => 'conforms',
      parts: { household: true, server: true, user: true },
      requiresSecrets: { household: false, server: false, user: false },
    },
  });

  // The mock carries every delegate the loader reads; its jest types are not Prisma's.
  const tx = () => db as unknown as Prisma.TransactionClient;
  const inForce = () => loadConsentDecisionsInForce(tx(), SLUG, reader);

  beforeEach(() => {
    db = createMockDatabaseService();
    reader.read.mockReset().mockReturnValue(requestedAt(...Object.values(PluginGrantScope)));
    db.householdPlugin.findMany.mockResolvedValue([]);
    db.userPlugin.findMany.mockResolvedValue([]);
  });

  it('reads the Granted decisions on the slug', async () => {
    db.pluginGrant.findMany.mockResolvedValue([]);

    await expect(inForce()).resolves.toEqual([]);
    expect(db.pluginGrant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { permissionSlug: SLUG, status: PluginGrantStatus.Granted } }),
    );
  });

  it('keeps a server decision of an enabled, installed plugin whose manifest requests it, and reads that manifest as stored', async () => {
    db.pluginGrant.findMany.mockResolvedValue([stored()] as never);

    await expect(inForce()).resolves.toEqual([
      { scopeType: PluginGrantScope.Server, decidedRiskLevel: RiskLevel.Low, status: PluginGrantStatus.Granted },
    ]);
    expect(reader.read).toHaveBeenCalledWith({ slug: 'tabletop-sync', version: '1.0.0', manifestJson: {} });
  });

  it('drops a decision of a disabled plugin, and one of an uninstalled plugin', async () => {
    db.pluginGrant.findMany.mockResolvedValue([
      stored({ plugin: { ...stored().plugin, enabled: false } }),
      stored({ pluginId: 'plugin-2', plugin: { ...stored().plugin, uninstalledAt: new Date('2026-11-01') } }),
    ] as never);

    await expect(inForce()).resolves.toEqual([]);
  });

  it('drops a decision the active manifest does not request at its scope', async () => {
    reader.read.mockReturnValue(requestedAt(PluginGrantScope.Household));
    db.pluginGrant.findMany.mockResolvedValue([stored()] as never);

    await expect(inForce()).resolves.toEqual([]);
  });

  it('drops every decision of a plugin whose stored manifest fails re-validation, as the read rejects its ability', async () => {
    reader.read.mockReturnValue({ valid: false, detail: 'manifest.permissions[0]: unknown scope' });
    db.pluginGrant.findMany.mockResolvedValue([stored()] as never);

    await expect(inForce()).resolves.toEqual([]);
  });

  it('counts nothing in force in a process that registers no manifest reader, where no decision confers', async () => {
    db.pluginGrant.findMany.mockResolvedValue([stored()] as never);

    await expect(loadConsentDecisionsInForce(tx(), SLUG, undefined)).resolves.toEqual([]);
  });

  describe('a household decision is in force only while its unit is served (#1151)', () => {
    const household = (householdId: string, pluginId = 'plugin-1') =>
      stored({ pluginId, scopeType: PluginGrantScope.Household, scopeId: householdId });
    const row = (householdId: string, overrides: Record<string, unknown> = {}) => ({
      householdId,
      pluginId: 'plugin-1',
      enabled: true,
      config: {},
      ...overrides,
    });
    /** A reading that requests the slug at household scope, with the rest of the manifest as `overrides` has it. */
    const householdManifest = (overrides: Record<string, unknown>) => {
      const reading = requestedAt(PluginGrantScope.Household);

      return { ...reading, manifest: { ...reading.manifest, ...overrides } };
    };

    it("keeps a household decision only while the household's unit enablement is switched on", async () => {
      db.pluginGrant.findMany.mockResolvedValue(
        ['served', 'disabled', 'no-unit-enablement'].map((id) => household(id)) as never,
      );
      db.householdPlugin.findMany.mockResolvedValue([row('served'), row('disabled', { enabled: false })] as never);

      const kept = await inForce();

      expect(kept).toHaveLength(1);
      expect(kept[0]).toMatchObject({ scopeType: PluginGrantScope.Household });
      expect(db.householdPlugin.findMany).toHaveBeenCalledTimes(1);
      expect(db.householdPlugin.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: { householdId: true, pluginId: true, enabled: true, config: true } }),
      );
    });

    it("drops a household decision whose retained settings the active household part's schema rejects", async () => {
      const judgeSettings = jest.fn((part: PluginSettingsPart, held: PluginHeldSettings) =>
        part === 'household' && (held.document as { webhookUrl?: unknown }).webhookUrl === 42 ? 'rejected' : 'conforms',
      );
      reader.read.mockReturnValue(householdManifest({ judgeSettings }));
      db.pluginGrant.findMany.mockResolvedValue(['conforms', 'rejected'].map((id) => household(id)) as never);
      db.householdPlugin.findMany.mockResolvedValue([
        row('conforms', { config: { webhookUrl: 'https://x.test' } }),
        row('rejected', { config: { webhookUrl: 42 } }),
      ] as never);

      const kept = await inForce();

      expect(kept).toHaveLength(1);
      expect(judgeSettings).toHaveBeenCalledWith(
        'household',
        expect.objectContaining({ document: { webhookUrl: 42 } }),
      );
      // One plugin, two decisions: its manifest is read once.
      expect(reader.read).toHaveBeenCalledTimes(1);
    });

    it('judges a stored JSON null as itself, not as the empty document', async () => {
      // `config` is a Json column: a stored `null` is a document the rule
      // rejects, never one read as `{}`.
      const judgeSettings = jest.fn((part: PluginSettingsPart, held: PluginHeldSettings) =>
        part === 'household' && held.document === null ? 'rejected' : 'conforms',
      );
      reader.read.mockReturnValue(householdManifest({ judgeSettings }));
      db.pluginGrant.findMany.mockResolvedValue([household('stored-null')] as never);
      db.householdPlugin.findMany.mockResolvedValue([row('stored-null', { config: null })] as never);

      await expect(inForce()).resolves.toEqual([]);
      expect(judgeSettings).toHaveBeenCalledWith('household', expect.objectContaining({ document: null }));
    });

    it('drops a household decision under a manifest with no household surface', async () => {
      reader.read.mockReturnValue(householdManifest({ householdSurface: false }));
      db.pluginGrant.findMany.mockResolvedValue(['h1', 'h2'].map((id) => household(id)) as never);
      db.householdPlugin.findMany.mockResolvedValue([row('h1'), row('h2')] as never);

      await expect(inForce()).resolves.toEqual([]);
      expect(reader.read).toHaveBeenCalledTimes(1);
    });

    it('drops only the household decisions of a plugin whose settings schema cannot be used, and resolves', async () => {
      reader.read.mockImplementation(({ slug }: { slug: string }) =>
        householdManifest({ judgeSettings: () => (slug === 'broken-schema' ? 'schema-unusable' : 'conforms') }),
      );
      const broken = { ...stored().plugin, slug: 'broken-schema' };
      // A decision carries no plugin id, so the two plugins' decisions differ
      // in their risk level to tell which survive.
      const brokenDecision = (householdId: string) =>
        stored({
          pluginId: 'plugin-2',
          scopeType: PluginGrantScope.Household,
          scopeId: householdId,
          decidedRiskLevel: RiskLevel.High,
          plugin: broken,
        });
      db.pluginGrant.findMany.mockResolvedValue([
        household('h1', 'plugin-1'),
        household('h2', 'plugin-1'),
        brokenDecision('h1'),
        brokenDecision('h2'),
      ] as never);
      db.householdPlugin.findMany.mockResolvedValue([
        row('h1'),
        row('h2'),
        row('h1', { pluginId: 'plugin-2' }),
        row('h2', { pluginId: 'plugin-2' }),
      ] as never);

      const kept = await inForce();

      const usable = {
        scopeType: PluginGrantScope.Household,
        decidedRiskLevel: RiskLevel.Low,
        status: PluginGrantStatus.Granted,
      };
      expect(kept).toEqual([usable, usable]);
      // Each plugin's manifest is read once, however many decisions it holds.
      expect(reader.read).toHaveBeenCalledTimes(2);
    });
  });

  it("keeps a user decision only while the user's enablement row serves the plugin", async () => {
    const user = (userId: string) => stored({ scopeType: PluginGrantScope.User, scopeId: userId });
    db.pluginGrant.findMany.mockResolvedValue(['served', 'disabled', 'no-row'].map(user) as never);
    db.userPlugin.findMany.mockResolvedValue([
      { userId: 'served', pluginId: 'plugin-1', enabled: true, config: {} },
      { userId: 'disabled', pluginId: 'plugin-1', enabled: false, config: {} },
    ] as never);

    const kept = await inForce();

    expect(kept).toEqual([
      { scopeType: PluginGrantScope.User, decidedRiskLevel: RiskLevel.Low, status: PluginGrantStatus.Granted },
    ]);
  });

  it("does not take one plugin's enablement row for another's", async () => {
    db.pluginGrant.findMany.mockResolvedValue([
      stored({ pluginId: 'plugin-2', scopeType: PluginGrantScope.Household, scopeId: 'h1' }),
    ] as never);
    db.householdPlugin.findMany.mockResolvedValue([
      { householdId: 'h1', pluginId: 'plugin-1', enabled: true, config: {} },
    ] as never);

    await expect(inForce()).resolves.toEqual([]);
  });

  /**
   * The server's settings (`Plugin.config`) are judged for every unit, as the
   * ability read judges them (#697): while the active server part's schema
   * rejects them, or cannot be used (#581), no decision of the plugin confers anything at any scope,
   * so none is in force for an edit to take away.
   */
  describe("the server's settings (#697)", () => {
    const REJECTED = { webhookUrl: 42 };

    /** One decision at each scope, the household's and the user's units switched on and holding conforming documents. */
    const everyScope = (
      pluginId: string,
      plugin: Record<string, unknown>,
      decidedRiskLevel: RiskLevel = RiskLevel.Low,
    ) => [
      stored({ pluginId, plugin, decidedRiskLevel }),
      stored({ pluginId, plugin, decidedRiskLevel, scopeType: PluginGrantScope.Household, scopeId: 'h1' }),
      stored({ pluginId, plugin, decidedRiskLevel, scopeType: PluginGrantScope.User, scopeId: 'u1' }),
    ];

    /** A reading that requests the slug at every scope, its settings parts judging as `judgeSettings` does. */
    const judging = (judgeSettings: (part: PluginSettingsPart, held: PluginHeldSettings) => string) => {
      const reading = requestedAt(...Object.values(PluginGrantScope));

      return { ...reading, manifest: { ...reading.manifest, judgeSettings } };
    };

    beforeEach(() => {
      db.householdPlugin.findMany.mockResolvedValue(
        ['plugin-1', 'plugin-2'].map((pluginId) => ({
          householdId: 'h1',
          pluginId,
          enabled: true,
          config: {},
        })) as never,
      );
      db.userPlugin.findMany.mockResolvedValue(
        ['plugin-1', 'plugin-2'].map((pluginId) => ({ userId: 'u1', pluginId, enabled: true, config: {} })) as never,
      );
    });

    // A user's own settings are judged by the user part, as the ability read
    // judges them, and read with the unit enablement in the same query (#228).
    it("counts a user decision in force only while the user's own document fits the user part (#228)", async () => {
      const judgeSettings = jest.fn((part: PluginSettingsPart, held: PluginHeldSettings) =>
        part === 'user' && held.document === REJECTED ? 'rejected' : 'conforms',
      );
      reader.read.mockReturnValue(judging(judgeSettings));
      db.userPlugin.findMany.mockResolvedValue([
        { userId: 'u1', pluginId: 'plugin-1', enabled: true, config: REJECTED },
        { userId: 'u1', pluginId: 'plugin-2', enabled: true, config: {} },
      ] as never);
      db.pluginGrant.findMany.mockResolvedValue([
        ...everyScope('plugin-1', stored().plugin),
        ...everyScope('plugin-2', { ...stored().plugin, slug: 'other-plugin' }, RiskLevel.High),
      ] as never);

      const kept = await inForce();

      expect(kept).toEqual([
        ...[PluginGrantScope.Server, PluginGrantScope.Household].map((scopeType) => ({
          scopeType,
          decidedRiskLevel: RiskLevel.Low,
          status: PluginGrantStatus.Granted,
        })),
        ...[PluginGrantScope.Server, PluginGrantScope.Household, PluginGrantScope.User].map((scopeType) => ({
          scopeType,
          decidedRiskLevel: RiskLevel.High,
          status: PluginGrantStatus.Granted,
        })),
      ]);
      expect(db.userPlugin.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: { userId: true, pluginId: true, enabled: true, config: true } }),
      );
      expect(judgeSettings).toHaveBeenCalledWith('user', expect.objectContaining({ document: REJECTED }));
    });

    it("reads a user's own secret names only for a plugin whose user part requires one (#228)", async () => {
      // plugin-1's user part requires `personalToken`, which u1 has set.
      // plugin-2 requires none, so no secret of it is read.
      reader.read.mockImplementation(({ slug }: { slug: string }) => {
        const reading = requestedAt(...Object.values(PluginGrantScope));
        const requiring = slug === 'tabletop-sync';

        return {
          ...reading,
          manifest: {
            ...reading.manifest,
            requiresSecrets: { household: false, server: false, user: requiring },
            judgeSettings: (part: PluginSettingsPart, held: PluginHeldSettings) =>
              !requiring || part !== 'user' || held.secrets.has('personalToken') ? 'conforms' : 'rejected',
          },
        };
      });
      db.pluginSecret.findMany.mockResolvedValue([
        { pluginId: 'plugin-1', scopeType: PluginGrantScope.User, scopeId: 'u1', name: 'personalToken' },
      ] as never);
      db.pluginGrant.findMany.mockResolvedValue([
        ...everyScope('plugin-1', stored().plugin),
        ...everyScope('plugin-2', { ...stored().plugin, slug: 'other-plugin' }, RiskLevel.High),
      ] as never);

      const kept = await inForce();

      expect(kept).toHaveLength(6);
      expect(db.pluginSecret.findMany).toHaveBeenCalledTimes(1);
      expect(db.pluginSecret.findMany).toHaveBeenCalledWith({
        // The one query names every unit counted; only plugin-1 requires a
        // secret in a part they are judged by.
        where: {
          pluginId: { in: ['plugin-1'] },
          OR: [
            { scopeType: PluginGrantScope.Server, scopeId: '' },
            { scopeType: PluginGrantScope.Household, scopeId: 'h1' },
            { scopeType: PluginGrantScope.User, scopeId: 'u1' },
          ],
        },
        select: { pluginId: true, scopeType: true, scopeId: true, name: true },
      });
    });

    it('counts no decision as affected while the server document fails (#697)', async () => {
      const judgeSettings = jest.fn((part: PluginSettingsPart, held: PluginHeldSettings) =>
        part === 'server' && held.document === REJECTED ? 'rejected' : 'conforms',
      );
      reader.read.mockReturnValue(judging(judgeSettings));
      // The control: a second plugin whose server document conforms keeps all
      // three. Its decisions are told apart by their risk level, since a
      // decision in force carries no plugin id.
      db.pluginGrant.findMany.mockResolvedValue([
        ...everyScope('plugin-1', { ...stored().plugin, config: REJECTED }),
        ...everyScope('plugin-2', { ...stored().plugin, slug: 'other-plugin' }, RiskLevel.High),
      ] as never);

      const kept = await inForce();

      expect(kept).toEqual(
        [PluginGrantScope.Server, PluginGrantScope.Household, PluginGrantScope.User].map((scopeType) => ({
          scopeType,
          decidedRiskLevel: RiskLevel.High,
          status: PluginGrantStatus.Granted,
        })),
      );
      expect(judgeSettings).toHaveBeenCalledWith('server', expect.objectContaining({ document: REJECTED }));
    });

    it('counts no decision as affected under a settings schema that cannot be used, at any scope (#697)', async () => {
      reader.read.mockReturnValue(judging(() => 'schema-unusable'));
      db.pluginGrant.findMany.mockResolvedValue(everyScope('plugin-1', stored().plugin) as never);

      await expect(inForce()).resolves.toEqual([]);
    });

    it('counts a decision in force only while the secrets its units require are set, in one more query (#581)', async () => {
      // plugin-1's server part requires `token`, which is set, and its
      // household part `apiKey`, which h1 lacks. plugin-2 requires none, so
      // no secret of it is read.
      reader.read.mockImplementation(({ slug }: { slug: string }) => {
        const reading = requestedAt(...Object.values(PluginGrantScope));
        const requiring = slug === 'tabletop-sync';

        return {
          ...reading,
          manifest: {
            ...reading.manifest,
            requiresSecrets: { household: requiring, server: requiring, user: false },
            // The user part requires no secret, so a user's unit is judged
            // as conforming on its own part (#228).
            judgeSettings: (part: PluginSettingsPart, held: PluginHeldSettings) =>
              !requiring || part === 'user' || held.secrets.has(part === 'server' ? 'token' : 'apiKey')
                ? 'conforms'
                : 'rejected',
          },
        };
      });
      db.pluginSecret.findMany.mockResolvedValue([
        { pluginId: 'plugin-1', scopeType: PluginGrantScope.Server, scopeId: '', name: 'token' },
      ] as never);
      db.pluginGrant.findMany.mockResolvedValue([
        ...everyScope('plugin-1', stored().plugin),
        ...everyScope('plugin-2', { ...stored().plugin, slug: 'other-plugin' }, RiskLevel.High),
      ] as never);

      const kept = await inForce();

      expect(kept).toEqual([
        { scopeType: PluginGrantScope.Server, decidedRiskLevel: RiskLevel.Low, status: PluginGrantStatus.Granted },
        { scopeType: PluginGrantScope.User, decidedRiskLevel: RiskLevel.Low, status: PluginGrantStatus.Granted },
        ...[PluginGrantScope.Server, PluginGrantScope.Household, PluginGrantScope.User].map((scopeType) => ({
          scopeType,
          decidedRiskLevel: RiskLevel.High,
          status: PluginGrantStatus.Granted,
        })),
      ]);
      expect(db.pluginSecret.findMany).toHaveBeenCalledTimes(1);
      expect(db.pluginSecret.findMany).toHaveBeenCalledWith({
        where: {
          pluginId: { in: ['plugin-1'] },
          OR: [
            { scopeType: PluginGrantScope.Server, scopeId: '' },
            { scopeType: PluginGrantScope.Household, scopeId: 'h1' },
            { scopeType: PluginGrantScope.User, scopeId: 'u1' },
          ],
        },
        select: { pluginId: true, scopeType: true, scopeId: true, name: true },
      });
    });

    it('counts only the household decision whose own secrets hold the required one, from one names query for both (#581)', async () => {
      // Both households have a switched-on unit of plugin-1, whose household
      // part requires `apiKey`. Only h1 holds it; the server holds a secret of
      // the same name, which must not stand in for h2's. The two decisions are
      // told apart by risk level, since a decision in force carries no id.
      reader.read.mockImplementation(() => {
        const reading = requestedAt(...Object.values(PluginGrantScope));

        return {
          ...reading,
          manifest: {
            ...reading.manifest,
            requiresSecrets: { household: true, server: false, user: false },
            judgeSettings: (part: PluginSettingsPart, held: PluginHeldSettings) =>
              part === 'household' && !held.secrets.has('apiKey') ? 'rejected' : 'conforms',
          },
        };
      });
      db.householdPlugin.findMany.mockResolvedValue(
        ['h1', 'h2'].map((householdId) => ({ householdId, pluginId: 'plugin-1', enabled: true, config: {} })) as never,
      );
      db.pluginSecret.findMany.mockResolvedValue([
        { pluginId: 'plugin-1', scopeType: PluginGrantScope.Server, scopeId: '', name: 'apiKey' },
        { pluginId: 'plugin-1', scopeType: PluginGrantScope.Household, scopeId: 'h1', name: 'apiKey' },
      ] as never);
      db.pluginGrant.findMany.mockResolvedValue([
        stored({ scopeType: PluginGrantScope.Household, scopeId: 'h1', decidedRiskLevel: RiskLevel.Medium }),
        stored({ scopeType: PluginGrantScope.Household, scopeId: 'h2', decidedRiskLevel: RiskLevel.High }),
      ] as never);

      await expect(inForce()).resolves.toEqual([
        {
          scopeType: PluginGrantScope.Household,
          decidedRiskLevel: RiskLevel.Medium,
          status: PluginGrantStatus.Granted,
        },
      ]);
      expect(db.pluginSecret.findMany).toHaveBeenCalledTimes(1);
      expect(db.pluginSecret.findMany).toHaveBeenCalledWith({
        where: {
          pluginId: { in: ['plugin-1'] },
          OR: [
            { scopeType: PluginGrantScope.Server, scopeId: '' },
            { scopeType: PluginGrantScope.Household, scopeId: 'h1' },
            { scopeType: PluginGrantScope.Household, scopeId: 'h2' },
          ],
        },
        select: { pluginId: true, scopeType: true, scopeId: true, name: true },
      });
    });

    it('reads no secret names when no plugin counted requires a secret (#581)', async () => {
      db.pluginGrant.findMany.mockResolvedValue(everyScope('plugin-1', stored().plugin) as never);

      await expect(inForce()).resolves.toHaveLength(3);
      expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
    });

    it("reads each plugin's server document with its decisions, in the one decision query (#697)", async () => {
      db.pluginGrant.findMany.mockResolvedValue([]);

      await inForce();

      expect(db.pluginGrant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ plugin: { select: expect.objectContaining({ config: true }) } }),
        }),
      );
    });
  });
});
