import type { Actor, AuditContextService, PluginUnit } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import { scopeCoordinatesOfUnit } from '@bge/database';
import { EncryptionService } from '@bge/services';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { PluginUnitNotServedError } from '@boardgamesempire/plugin-contract';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import type { PluginConfigService } from '../config/plugin-config.service';
import type { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import { PluginSecretService } from '../secrets/plugin-secret.service';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import { PluginUnitSettingsReader } from './plugin-unit-settings.reader';

/** One stored secret as the fake table holds it. */
interface StoredSecret {
  ciphertext: string;
  name: string;
  pluginId: string;
  scopeId: string;
  scopeType: string;
  updatedAt: Date;
}

/** The parts of a `pluginSecret.findMany` the reader and the name query send. */
interface SecretQuery {
  readonly select: Readonly<Record<string, boolean>>;

  readonly where: {
    readonly name?: { readonly in: readonly string[] };
    readonly OR?: readonly { readonly scopeId: string; readonly scopeType: string }[];
    readonly pluginId: string | { readonly in: readonly string[] };
    readonly scopeId?: string;
    readonly scopeType?: string;
  };
}

/** One unit enablement as the fake tables hold it. */
interface UnitRow {
  config: unknown;
  enabled: boolean;
}

/** An EncryptionService under its own key, as the api and coordinator build it from `system.encryption_key`. */
const encryptionUnder = (key: string): EncryptionService =>
  new EncryptionService({ get: () => key } as unknown as ConstructorParameters<typeof EncryptionService>[0]);

const SLUG = 'acme.demo-sink';
const PLUGIN_ID = 'plugin-1';
const HOUSEHOLD: PluginUnit = { scopeType: 'Household', householdId: 'hh-1' };
const USER: PluginUnit = { scopeType: 'User', userId: 'user-1' };

/** A schema that needs `channel`, so a document without it does not conform. */
const CHANNEL_SCHEMA = {
  type: 'object',
  properties: { channel: { type: 'string' } },
  required: ['channel'],
};

/**
 * A household-scope manifest with all three parts: the server requires its
 * `apiKey` secret, the household part declares `token` (required) and `extra`,
 * and the user part declares `personalToken` (required).
 */
const MANIFEST: PluginManifest = buildPluginManifest({
  slug: SLUG,
  version: '1.2.0',
  scope: 'household',
  permissions: {
    declares: ['manage:digest'],
    checks: [
      {
        slug: 'manage:digest',
        required: true,
        reason: { en: 'Stores and manages the digests it owns.' },
        consentScope: 'household',
      },
      {
        slug: 'read:public_content',
        required: false,
        reason: { en: 'Shows public content excerpts inside per-user digests.' },
        consentScope: 'user',
      },
    ],
  },
  config: {
    server: {
      schema: { type: 'object', properties: { region: { type: 'string' } } },
      secrets: [{ name: 'apiKey', label: 'API key', required: true }],
    },
    household: {
      schema: CHANNEL_SCHEMA,
      required: false,
      secrets: [
        { name: 'token', label: 'Token', required: true },
        { name: 'extra', label: 'Extra', required: false },
      ],
    },
    user: {
      schema: CHANNEL_SCHEMA,
      required: false,
      secrets: [{ name: 'personalToken', label: 'Personal token', required: true }],
    },
  },
});

/** The same plugin with no `household` part: a household holds no settings under it. */
const MANIFEST_WITHOUT_HOUSEHOLD_PART: PluginManifest = {
  ...MANIFEST,
  config: { server: MANIFEST.config.server, user: MANIFEST.config.user },
};

describe('PluginUnitSettingsReader (#581, #228)', () => {
  const encryption = encryptionUnder('the-servers-own-key');
  let db: MockDatabaseService;
  let stored: StoredSecret[];
  let plugin: {
    config: unknown;
    enabled: boolean;
    id: string;
    manifestJson: unknown;
    slug: string;
    uninstalledAt: Date | null;
    version: string;
  };
  let householdRow: UnitRow | null;
  let userRow: UnitRow | null;
  let actor: Actor | null;
  let configService: jest.Mocked<Pick<PluginConfigService, 'snapshotFor'>>;
  let secretSnapshots: jest.Mocked<Pick<PluginSecretSnapshotService, 'snapshotFor'>>;
  let reader: PluginUnitSettingsReader;
  let errorLog: jest.SpyInstance;
  let warnLog: jest.SpyInstance;

  const store = (
    unit: PluginUnit,
    name: string,
    value: string,
    updatedAt = new Date('2026-12-05T10:00:00.000Z'),
  ): void => {
    const { scopeType, scopeId } = scopeCoordinatesOfUnit(unit);
    stored = stored.filter(
      (secret) => !(secret.scopeType === scopeType && secret.scopeId === scopeId && secret.name === name),
    );
    stored.push({ pluginId: PLUGIN_ID, scopeType, scopeId, name, ciphertext: encryption.encrypt(value), updatedAt });
  };

  /** The stored secrets a `findMany` asks for, with only the columns it selects. */
  const querySecrets = (args: SecretQuery): Partial<StoredSecret>[] =>
    stored
      .filter((secret) => {
        const { where } = args;
        const pluginMatches =
          typeof where.pluginId === 'string'
            ? secret.pluginId === where.pluginId
            : where.pluginId.in.includes(secret.pluginId);
        const unitMatches =
          where.OR === undefined
            ? secret.scopeType === where.scopeType && secret.scopeId === where.scopeId
            : where.OR.some((unit) => unit.scopeType === secret.scopeType && unit.scopeId === secret.scopeId);
        const nameMatches = where.name === undefined || where.name.in.includes(secret.name);

        return pluginMatches && unitMatches && nameMatches;
      })
      .map((secret) => Object.fromEntries(Object.entries(secret).filter(([column]) => args.select[column] === true)));

  /** The plugin acting for `unit`, as `PluginActorScope.run` puts it in CLS. */
  const actingFor = (unit: PluginUnit, pluginId = PLUGIN_ID): Actor => ({
    kind: 'plugin',
    pluginId,
    unit,
    trigger: { kind: 'user', userId: 'user-9' },
  });

  /** A served household: the server conforms and the household is switched on with conforming settings. */
  const serveHousehold = (): void => {
    store(SERVER_PLUGIN_UNIT, 'apiKey', 'the-servers-key');
    householdRow = { enabled: true, config: { channel: 'household-room' } };
    store(HOUSEHOLD, 'token', 'the-households-token');
    store(HOUSEHOLD, 'extra', 'the-households-extra');
    actor = actingFor(HOUSEHOLD);
  };

  /** A served user: the server conforms and the user is switched on with conforming settings (#228). */
  const serveUser = (): void => {
    store(SERVER_PLUGIN_UNIT, 'apiKey', 'the-servers-key');
    userRow = { enabled: true, config: { channel: 'my-dm' } };
    store(USER, 'personalToken', 'the-users-token');
    actor = actingFor(USER);
  };

  beforeEach(() => {
    stored = [];
    plugin = {
      id: PLUGIN_ID,
      slug: SLUG,
      version: '1.2.0',
      enabled: true,
      uninstalledAt: null,
      manifestJson: MANIFEST,
      config: { region: 'eu' },
    };
    householdRow = null;
    userRow = null;
    actor = null;
    db = createMockDatabaseService();
    db.plugin.findUnique.mockImplementation((async () => plugin) as never);
    db.householdPlugin.findUnique.mockImplementation((async () => householdRow) as never);
    db.userPlugin.findUnique.mockImplementation((async () => userRow) as never);
    db.pluginSecret.findMany.mockImplementation((async (args: SecretQuery) => querySecrets(args)) as never);
    configService = { snapshotFor: jest.fn().mockReturnValue(Object.freeze({ region: 'snapshot' })) };
    secretSnapshots = { snapshotFor: jest.fn().mockReturnValue(Object.freeze({ apiKey: 'snapshot-key' })) };
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    warnLog = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    reader = new PluginUnitSettingsReader(
      db as never,
      { getActor: () => actor } as unknown as AuditContextService,
      new PluginConfigSchemaService(),
      new PluginSecretService(encryption),
      configService as unknown as PluginConfigService,
      secretSnapshots as unknown as PluginSecretSnapshotService,
      buildPluginModuleOptions(),
    );
  });

  afterEach(() => {
    errorLog.mockRestore();
    warnLog.mockRestore();
  });

  it('hands a served household its own document and secrets (#581)', async () => {
    serveHousehold();

    const config = await reader.config(SLUG, PLUGIN_ID);
    const secrets = await reader.secrets(SLUG, PLUGIN_ID);

    expect(config).toEqual({ channel: 'household-room' });
    expect(Object.isFrozen(config)).toBe(true);
    // The household's own secrets, every declared one, and none of the server's.
    expect(secrets).toEqual({ token: 'the-households-token', extra: 'the-households-extra' });
    expect(Object.isFrozen(secrets)).toBe(true);
    // The unit enablement read is the actor's own household's, never another's.
    expect(db.householdPlugin.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { householdId_pluginId: { householdId: 'hh-1', pluginId: PLUGIN_ID } } }),
    );
  });

  it('hands a served user their own document and secrets (#228)', async () => {
    store(SERVER_PLUGIN_UNIT, 'apiKey', 'the-servers-key');
    store(HOUSEHOLD, 'token', 'the-households-token');
    userRow = { enabled: true, config: { channel: 'my-dm' } };
    store(USER, 'personalToken', 'the-users-token');
    actor = actingFor(USER);

    await expect(reader.config(SLUG, PLUGIN_ID)).resolves.toEqual({ channel: 'my-dm' });
    await expect(reader.secrets(SLUG, PLUGIN_ID)).resolves.toEqual({ personalToken: 'the-users-token' });
    expect(db.userPlugin.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId_pluginId: { userId: 'user-1', pluginId: PLUGIN_ID } } }),
    );
  });

  it('answers the Server unit with the snapshots current() hands over, once it is served (#581)', async () => {
    store(SERVER_PLUGIN_UNIT, 'apiKey', 'the-servers-key');
    actor = actingFor(SERVER_PLUGIN_UNIT);

    await expect(reader.config(SLUG, PLUGIN_ID)).resolves.toEqual({ region: 'snapshot' });
    await expect(reader.secrets(SLUG, PLUGIN_ID)).resolves.toEqual({ apiKey: 'snapshot-key' });
    expect(configService.snapshotFor).toHaveBeenCalledWith(SLUG);
    expect(secretSnapshots.snapshotFor).toHaveBeenCalledWith(SLUG);

    // A switched-off plugin serves no unit, the Server unit included.
    plugin.enabled = false;
    await expect(reader.config(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
    await expect(reader.secrets(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);

    // Nor does an uninstalled one.
    plugin.enabled = true;
    plugin.uninstalledAt = new Date('2026-12-05T12:00:00.000Z');
    await expect(reader.config(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
    await expect(reader.secrets(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);

    // Nor a plugin whose row is gone.
    plugin.uninstalledAt = null;
    db.plugin.findUnique.mockImplementation((async () => null) as never);
    await expect(reader.config(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
    await expect(reader.secrets(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
  });

  it.each<[string, () => void]>([
    [
      'switched off',
      () => {
        householdRow = { enabled: false, config: { channel: 'household-room' } };
      },
    ],
    [
      'dormant',
      () => {
        // The household's document lacks `channel`, which its part requires.
        householdRow = { enabled: true, config: {} };
      },
    ],
    [
      'never switched on',
      () => {
        householdRow = null;
      },
    ],
  ])(
    'refuses a household that is switched off, dormant, or never switched on with PluginUnitNotServedError, never {} (#390, #581): %s',
    async (_state, arrange) => {
      serveHousehold();
      arrange();

      const config = reader.config(SLUG, PLUGIN_ID);
      const secrets = reader.secrets(SLUG, PLUGIN_ID);

      await expect(config).rejects.toThrow(PluginUnitNotServedError);
      await expect(config).rejects.toMatchObject({
        code: 'PLUGIN_UNIT_NOT_SERVED',
        pluginSlug: SLUG,
        scopeType: 'Household',
      });
      await expect(secrets).rejects.toThrow(PluginUnitNotServedError);
    },
  );

  it.each<[string, () => void]>([
    [
      'switched off',
      () => {
        userRow = { enabled: false, config: { channel: 'my-dm' } };
      },
    ],
    [
      'never switched on',
      () => {
        userRow = null;
      },
    ],
    [
      'holding a document the user part rejects',
      () => {
        // The user's document lacks `channel`, which the user part requires.
        userRow = { enabled: true, config: {} };
      },
    ],
    [
      'missing a required user secret',
      () => {
        stored = stored.filter((secret) => secret.name !== 'personalToken');
      },
    ],
  ])('refuses a user who is %s with PluginUnitNotServedError, never {} (#228)', async (_state, arrange) => {
    serveUser();
    // The served user reads their own settings first, so the refusal below is the arrangement's.
    await expect(reader.config(SLUG, PLUGIN_ID)).resolves.toEqual({ channel: 'my-dm' });
    arrange();

    const config = reader.config(SLUG, PLUGIN_ID);
    const secrets = reader.secrets(SLUG, PLUGIN_ID);

    await expect(config).rejects.toThrow(PluginUnitNotServedError);
    await expect(config).rejects.toMatchObject({ code: 'PLUGIN_UNIT_NOT_SERVED', pluginSlug: SLUG, scopeType: 'User' });
    await expect(secrets).rejects.toThrow(PluginUnitNotServedError);
  });

  it('answers {} for a served household whose kind the manifest has no settings part for, withholding a retained document (#581)', async () => {
    serveHousehold();
    plugin.manifestJson = MANIFEST_WITHOUT_HOUSEHOLD_PART;
    // Retained from a manifest that declared the part; withheld now, as its secrets are.
    householdRow = { enabled: true, config: { channel: 'old' } };

    await expect(reader.config(SLUG, PLUGIN_ID)).resolves.toEqual({});
    await expect(reader.secrets(SLUG, PLUGIN_ID)).resolves.toEqual({});
  });

  it('refuses when the stored manifest fails re-validation (#581)', async () => {
    serveHousehold();
    // The stored manifest says 1.2.0: the row and its manifest disagree.
    plugin.version = '9.9.9';

    const refusal = reader.config(SLUG, PLUGIN_ID);

    await expect(refusal).rejects.toThrow(PluginUnitNotServedError);
    await expect(refusal).rejects.toMatchObject({ scopeType: 'Household' });
    await expect(reader.secrets(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);

    const lines = warnLog.mock.calls.map(([line]) => String(line));
    expect(lines).toEqual([expect.stringContaining(`Plugin '${SLUG}': its stored manifest fails re-validation`)]);
    // The line names the plugin and the reason, never a setting or a secret.
    for (const value of ['eu', 'household-room', 'the-servers-key', 'the-households-token']) {
      expect(lines[0]).not.toContain(value);
    }
  });

  it('warns once per reason about a stored manifest that fails re-validation, and anew after it validates (#581)', async () => {
    serveHousehold();
    plugin.version = '9.9.9';

    for (let call = 0; call < 3; call += 1) {
      await expect(reader.config(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
    }

    expect(warnLog).toHaveBeenCalledTimes(1);

    // A different reason is warned at once.
    plugin.version = '9.9.8';
    await expect(reader.config(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
    expect(warnLog).toHaveBeenCalledTimes(2);

    // Once it validates the slug is forgotten, so the same failure is warned again.
    plugin.version = '1.2.0';
    await expect(reader.config(SLUG, PLUGIN_ID)).resolves.toEqual({ channel: 'household-room' });
    plugin.version = '9.9.8';
    await expect(reader.config(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
    expect(warnLog).toHaveBeenCalledTimes(3);
  });

  it('refuses a household whose required secret is not set (#581)', async () => {
    serveHousehold();
    stored = stored.filter((secret) => secret.name !== 'token');

    await expect(reader.config(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
    await expect(reader.secrets(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
  });

  it('refuses every unit while the server document fails (#697)', async () => {
    serveHousehold();
    // `region` must be a string: the server's own document no longer conforms.
    plugin.config = { region: 42 };

    for (const unit of [HOUSEHOLD, SERVER_PLUGIN_UNIT]) {
      actor = actingFor(unit);
      await expect(reader.config(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
      await expect(reader.secrets(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
    }

    userRow = { enabled: true, config: { channel: 'my-dm' } };
    actor = actingFor(USER);
    await expect(reader.config(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);

    // A missing required server secret fails the server's settings the same way.
    plugin.config = { region: 'eu' };
    stored = stored.filter((secret) => secret.name !== 'apiKey');
    actor = actingFor(HOUSEHOLD);
    await expect(reader.secrets(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
  });

  it('refuses outside an actor scope (#581)', async () => {
    serveHousehold();

    for (const outside of [
      null,
      { kind: 'user', userId: 'user-1' } satisfies Actor,
      // Another plugin's scope is not this plugin's.
      actingFor(HOUSEHOLD, 'plugin-2'),
    ]) {
      actor = outside;
      const refusal = reader.config(SLUG, PLUGIN_ID);

      await expect(refusal).rejects.toThrow(PluginUnitNotServedError);
      await expect(refusal).rejects.toMatchObject({ pluginSlug: SLUG, scopeType: null });
      await expect(reader.secrets(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
    }

    // Refused before anything is read.
    expect(db.plugin.findUnique).not.toHaveBeenCalled();
    expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
  });

  it('reads again on every call, so a settings write is seen at once (#581)', async () => {
    serveHousehold();

    await expect(reader.config(SLUG, PLUGIN_ID)).resolves.toEqual({ channel: 'household-room' });
    await expect(reader.secrets(SLUG, PLUGIN_ID)).resolves.toMatchObject({ token: 'the-households-token' });

    householdRow = { enabled: true, config: { channel: 'renamed-room' } };
    store(HOUSEHOLD, 'token', 'rotated-token', new Date('2026-12-05T11:00:00.000Z'));

    await expect(reader.config(SLUG, PLUGIN_ID)).resolves.toEqual({ channel: 'renamed-room' });
    await expect(reader.secrets(SLUG, PLUGIN_ID)).resolves.toMatchObject({ token: 'rotated-token' });

    // And a switch-off is seen at once too.
    householdRow = { enabled: false, config: { channel: 'renamed-room' } };
    await expect(reader.config(SLUG, PLUGIN_ID)).rejects.toThrow(PluginUnitNotServedError);
  });

  it('logs a secret that no longer decrypts once, and leaves it out (#581)', async () => {
    serveHousehold();
    // Stored under a key the server no longer holds.
    const foreign = encryptionUnder('a-key-the-server-lost');
    stored = stored.map((secret) =>
      secret.name === 'extra' ? { ...secret, ciphertext: foreign.encrypt('lost-value') } : secret,
    );

    await expect(reader.secrets(SLUG, PLUGIN_ID)).resolves.toEqual({ token: 'the-households-token' });
    await expect(reader.secrets(SLUG, PLUGIN_ID)).resolves.toEqual({ token: 'the-households-token' });

    const lines = errorLog.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("'extra'"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("the Household unit 'hh-1'");
    expect(lines[0]).not.toContain('lost-value');
  });
});
