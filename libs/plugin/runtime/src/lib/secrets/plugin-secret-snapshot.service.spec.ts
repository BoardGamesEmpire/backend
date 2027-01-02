import type { AuditContextService } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import type { SecureHttpService } from '@bge/secure-http';
import { EncryptionService } from '@bge/services';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { PluginActivityRecorder } from '../activity/plugin-activity.recorder';
import type { PluginConfigEventsService, PluginConfigReloadHandler } from '../config/plugin-config-events.service';
import { PluginConfigService } from '../config/plugin-config.service';
import { PluginContextFactory } from '../context/plugin-context.factory';
import type { PluginUnitSettingsReader } from '../context/plugin-unit-settings.reader';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import { PluginSecretSnapshotService } from './plugin-secret-snapshot.service';
import { PluginSecretService } from './plugin-secret.service';

/** One stored secret as the fake table holds it. */
interface StoredSecret {
  ciphertext: string;
  name: string;
  updatedAt: Date;
}

/** What the service asks of the secret table: the declared names, and the columns it reads. */
interface SecretRead {
  readonly select: Readonly<Record<string, boolean>>;
  readonly where: { readonly name: { readonly in: readonly string[] } };
}

/** An EncryptionService under its own key, as the api and coordinator build it from `system.encryption_key`. */
const encryptionUnder = (key: string): EncryptionService =>
  new EncryptionService({ get: () => key } as unknown as ConstructorParameters<typeof EncryptionService>[0]);

const SLUG = 'acme.demo-sink';
const PLUGIN_ID = 'plugin-1';

/** The fixture manifest with server secrets `token` and `region`, and a settings schema of its own. */
const manifestDeclaring = (...names: readonly string[]): PluginManifest =>
  buildPluginManifest({
    config: {
      server: {
        schema: { type: 'object', properties: { endpoint: { type: 'string' } } },
        secrets: names.map((name) => ({ name, label: name, required: false })),
      },
    },
  });

describe('PluginSecretSnapshotService (#581)', () => {
  const encryption = encryptionUnder('the-servers-own-key');
  const options = buildPluginModuleOptions();
  let db: MockDatabaseService;
  let stored: StoredSecret[];
  let row: { id: string; manifestJson: unknown; slug: string; uninstalledAt: Date | null; version: string };
  let reloadHandlers: PluginConfigReloadHandler[];
  let events: PluginConfigEventsService;
  let configService: PluginConfigService;
  let snapshots: PluginSecretSnapshotService;
  let errorLog: jest.SpyInstance;

  const store = (name: string, value: string, updatedAt = new Date('2026-12-05T10:00:00.000Z')): void => {
    stored = stored.filter((secret) => secret.name !== name);
    stored.push({ name, ciphertext: encryption.encrypt(value), updatedAt });
  };

  /** The stored secrets a `findMany` asks for, with the columns it selects. */
  const readSecrets = (args: SecretRead): Partial<StoredSecret>[] =>
    stored
      .filter((secret) => args.where.name.in.includes(secret.name))
      .map((secret) => Object.fromEntries(Object.entries(secret).filter(([column]) => args.select[column] === true)));

  const flush = async (): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve));
  };

  /** Delivers a message on the reload channel, as Redis would to every subscriber. */
  const reload = async (slug = SLUG): Promise<void> => {
    for (const handler of reloadHandlers) {
      await handler({ slug });
    }
  };

  const contextFor = (manifest: PluginManifest) =>
    new PluginContextFactory(
      { emit: jest.fn() } as unknown as EventEmitter2,
      configService,
      snapshots,
      { getActor: jest.fn().mockReturnValue(null) } as unknown as AuditContextService,
      { request: jest.fn() } as unknown as SecureHttpService,
      { record: jest.fn() } as unknown as PluginActivityRecorder,
      {} as PluginUnitSettingsReader,
    ).create({ pluginId: PLUGIN_ID, slug: SLUG, installedAt: new Date(), manifest });

  beforeEach(async () => {
    stored = [];
    reloadHandlers = [];
    row = {
      id: PLUGIN_ID,
      slug: SLUG,
      version: '1.2.0',
      manifestJson: manifestDeclaring('token', 'region'),
      uninstalledAt: null,
    };
    db = createMockDatabaseService();
    db.plugin.findUnique.mockImplementation((async () => row) as never);
    db.pluginSecret.findMany.mockImplementation((async (args: SecretRead) => readSecrets(args)) as never);
    events = {
      subscribe: jest.fn(async (handler: PluginConfigReloadHandler) => {
        reloadHandlers.push(handler);

        return async () => undefined;
      }),
      publish: jest.fn(),
    } as unknown as PluginConfigEventsService;
    configService = new PluginConfigService(db as unknown as DatabaseService, events);
    snapshots = new PluginSecretSnapshotService(
      db as unknown as DatabaseService,
      events,
      new PluginSecretService(encryption),
      options,
    );
    await configService.onModuleInit();
    await snapshots.onModuleInit();
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('a loaded plugin reads its server secrets through context.secrets.current() (#581)', async () => {
    store('token', 'tok-0123456789');
    const manifest = manifestDeclaring('token', 'region');

    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest });
    const current = contextFor(manifest).secrets.current();

    expect(current).toEqual({ token: 'tok-0123456789' });
    expect(Object.isFrozen(current)).toBe(true);
  });

  it('a secret write reaches the snapshot through the reload channel (#581)', async () => {
    store('token', 'tok-before');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token', 'region') });

    store('token', 'tok-after', new Date('2026-12-05T11:00:00.000Z'));
    store('region', 'eu-west');
    await reload();

    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-after', region: 'eu-west' });
  });

  // A plugin that logs its settings must not spill a credential (#581).
  it('context.config.current() never holds a secret (#581)', async () => {
    store('token', 'tok-0123456789');
    const manifest = manifestDeclaring('token', 'region');
    configService.prime(SLUG, { endpoint: 'https://api.example.com' });

    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest });
    const context = contextFor(manifest);

    expect(context.config.current()).toEqual({ endpoint: 'https://api.example.com' });
    expect(JSON.stringify(context.config.current())).not.toContain('tok-0123456789');
    expect(context.secrets.current()).toEqual({ token: 'tok-0123456789' });
  });

  // Uninstall publishes on the same channel; an uninstalled plugin has no
  // code that could use a credential (#581).
  it("an uninstalled plugin's secrets snapshot is dropped (#581)", async () => {
    store('token', 'tok-0123456789');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

    row = { ...row, uninstalledAt: new Date('2026-12-05T12:00:00.000Z') };
    await reload();

    expect(snapshots.snapshotFor(SLUG)).toEqual({});
    expect(Object.isFrozen(snapshots.snapshotFor(SLUG))).toBe(true);

    // Gone for good: a later message does not bring it back.
    row = { ...row, uninstalledAt: null };
    await reload();
    expect(snapshots.snapshotFor(SLUG)).toEqual({});
  });

  it('a secret that no longer decrypts is left out of current() (#581)', async () => {
    const earlierKey = encryptionUnder('the-servers-earlier-key');
    stored.push({
      name: 'region',
      ciphertext: earlierKey.encrypt('eu-west-old'),
      updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    });
    store('token', 'tok-0123456789');

    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token', 'region') });
    await reload();
    await snapshots.refreshOnInterval();

    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-0123456789' });

    // Logged once for the operator, by plugin, unit and name, however often
    // it is revealed again; never with a value or ciphertext. That one line
    // is all: EncryptionService logs nothing of its own on each reveal.
    const logged = errorLog.mock.calls.map((call) => call.map(String).join(' '));
    // (The settings snapshot, on the same reload channel, logs about this
    // spec's row having no settings column; only decryption is asked about.)
    expect(logged.filter((line) => /decrypt/i.test(line))).toEqual([
      expect.stringMatching(/acme.demo-sink.*secret 'region'.*the Server unit/),
    ]);
    for (const line of logged) {
      expect(line).not.toContain('eu-west-old');
      expect(line).not.toContain('tok-0123456789');
      expect(line).not.toContain(stored[0].ciphertext);
    }
  });

  // An activation or reinstall keeps a secret the new manifest no longer
  // declares, but withholds it (#581).
  it('reveals only the names the active manifest declares (#581)', async () => {
    store('token', 'tok-0123456789');
    store('region', 'eu-west');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token', 'region') });

    row = { ...row, manifestJson: manifestDeclaring('token') };
    await reload();

    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-0123456789' });
  });

  // Secrets are decrypted only in the process that loads the plugin (#581):
  // the api hears every slug's reload, data-gateway plugins' included.
  it('decrypts nothing for a plugin this process did not load (#581)', async () => {
    store('token', 'tok-0123456789');

    await reload('another-plugin');

    expect(snapshots.snapshotFor('another-plugin')).toEqual({});
    expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
  });

  it('keeps the last snapshot when a refresh fails, for the next message or interval to retry (#581)', async () => {
    store('token', 'tok-0123456789');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

    db.plugin.findUnique.mockRejectedValueOnce(new Error('database down'));
    await reload();

    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-0123456789' });
  });

  // The stored manifest is re-validated on every refresh. Activation validates
  // before it writes, so a row that fails here is corrupted server state, and
  // the loaded plugin runs under the manifest it loaded with. The snapshot is
  // kept, and stays primed, so repairing the row heals it on the next message.
  it('keeps the last snapshot when the stored manifest fails re-validation, and heals once it validates (#581)', async () => {
    store('token', 'tok-0123456789');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });
    const valid = row.manifestJson;
    row = { ...row, manifestJson: { not: 'a manifest' } };

    await reload();

    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-0123456789' });
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('keeping the ones it has'), expect.any(String));
    expect(errorLog).not.toHaveBeenCalledWith(expect.stringContaining('tok-0123456789'));

    store('token', 'tok-rotated-9876');
    row = { ...row, manifestJson: valid };
    await reload();

    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-rotated-9876' });
  });

  it('keeps the last snapshot when the stored manifest names another plugin (#581)', async () => {
    store('token', 'tok-0123456789');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });
    row = { ...row, slug: 'another-plugin' };

    await reload();

    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-0123456789' });
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('keeping the ones it has'), expect.any(String));
  });

  it('serves the frozen empty record to a plugin whose secrets could not be read at load (#581)', async () => {
    db.pluginSecret.findMany.mockRejectedValueOnce(new Error('database down'));

    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

    expect(snapshots.snapshotFor(SLUG)).toEqual({});

    // Primed all the same, so the next message heals it.
    store('token', 'tok-0123456789');
    await reload();
    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-0123456789' });
  });

  it('logs a failed refresh that rejects with something other than an Error, and keeps the snapshot (#581)', async () => {
    store('token', 'tok-0123456789');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

    db.plugin.findUnique.mockRejectedValueOnce('database down');
    await snapshots.refresh(SLUG);

    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-0123456789' });
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('keeping the ones it has: database down'));
  });

  it('logs a failed load-time read that rejects with something other than an Error (#581)', async () => {
    db.pluginSecret.findMany.mockRejectedValueOnce('database down');

    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('until the next reload: database down'));
  });

  it('drops the snapshot of a plugin whose row is gone, and says so (#581)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    store('token', 'tok-0123456789');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

    db.plugin.findUnique.mockResolvedValueOnce(null as never);
    await snapshots.refresh(SLUG);

    expect(snapshots.snapshotFor(SLUG)).toEqual({});
    expect(warn).toHaveBeenCalledWith(`Plugin '${SLUG}' is gone: dropped its secrets`);
  });

  it('drops an evicted snapshot, and a refresh in flight does not bring it back (#581)', async () => {
    store('token', 'tok-0123456789');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

    let release: () => void = () => undefined;
    db.plugin.findUnique.mockImplementationOnce(
      (() =>
        new Promise((resolve) => {
          release = () => resolve(row);
        })) as never,
    );
    const inFlight = reload();
    snapshots.evict(SLUG);
    release();
    await inFlight;

    expect(snapshots.snapshotFor(SLUG)).toEqual({});
  });

  // A later refresh that fails says nothing about the secrets, so it must
  // not throw away what an earlier one read (#581).
  it("keeps an earlier refresh's result when a later one fails (#581)", async () => {
    store('token', 'tok-first');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

    let releaseEarlier: () => void = () => undefined;
    db.pluginSecret.findMany.mockImplementationOnce((async (args: SecretRead) => {
      await new Promise<void>((resolve) => {
        releaseEarlier = resolve;
      });

      return readSecrets(args);
    }) as never);
    store('token', 'tok-second', new Date('2026-12-05T11:00:00.000Z'));
    const earlier = snapshots.refresh(SLUG);
    await flush();
    db.plugin.findUnique.mockRejectedValueOnce(new Error('database down'));
    await snapshots.refresh(SLUG);
    releaseEarlier();
    await earlier;

    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-second' });
  });

  // A refresh that started before the slug was evicted and primed again read
  // the plugin the earlier load knew; it must not touch the new load's
  // snapshot (#581).
  it('a refresh in flight across an evict and a new prime does not drop the new snapshot on reading the plugin uninstalled (#581)', async () => {
    store('token', 'tok-0123456789');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

    let releaseStale: () => void = () => undefined;
    const uninstalled = { ...row, uninstalledAt: new Date('2026-12-05T12:00:00.000Z') };
    db.plugin.findUnique.mockImplementationOnce(
      (() =>
        new Promise((resolve) => {
          releaseStale = () => resolve(uninstalled);
        })) as never,
    );
    const stale = snapshots.refresh(SLUG);
    await flush();
    snapshots.evict(SLUG);
    // The new prime is still reading when the stale read of the uninstalled row lands.
    let releasePrime: () => void = () => undefined;
    db.pluginSecret.findMany.mockImplementationOnce((async (args: SecretRead) => {
      await new Promise<void>((resolve) => {
        releasePrime = resolve;
      });

      return readSecrets(args);
    }) as never);
    const priming = snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });
    await flush();
    releaseStale();
    await stale;
    releasePrime();
    await priming;

    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-0123456789' });
  });

  it('a refresh in flight across an evict and a failed new prime leaves no stale secret (#581)', async () => {
    store('token', 'tok-0123456789');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

    let releaseStale: () => void = () => undefined;
    db.pluginSecret.findMany.mockImplementationOnce((async (args: SecretRead) => {
      const seen = readSecrets(args);
      await new Promise<void>((resolve) => {
        releaseStale = resolve;
      });

      return seen;
    }) as never);
    const stale = snapshots.refresh(SLUG);
    await flush();
    snapshots.evict(SLUG);
    db.pluginSecret.findMany.mockRejectedValueOnce(new Error('database down'));
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });
    releaseStale();
    await stale;

    expect(snapshots.snapshotFor(SLUG)).toEqual({});
  });

  it('lets the later of two overlapping refreshes win (#581)', async () => {
    store('token', 'tok-first');
    await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

    // The earlier refresh reads the secrets before the write and answers after
    // the later refresh has.
    let releaseEarlier: () => void = () => undefined;
    db.pluginSecret.findMany.mockImplementationOnce((async (args: SecretRead) => {
      const seen = readSecrets(args);
      await new Promise<void>((resolve) => {
        releaseEarlier = resolve;
      });

      return seen;
    }) as never);
    const earlier = snapshots.refresh(SLUG);
    await flush();
    store('token', 'tok-second', new Date('2026-12-05T11:00:00.000Z'));
    await snapshots.refresh(SLUG);
    releaseEarlier();
    await earlier;

    expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-second' });
  });

  // A plugin in a separate process reads `secrets.current()` from a copy the
  // server pushes, so whoever pushes it must hear of each refresh (#197).
  describe('onRefreshed (#197)', () => {
    let refreshed: string[];

    beforeEach(() => {
      refreshed = [];
      snapshots.onRefreshed((slug) => refreshed.push(slug));
    });

    it('tells its listeners once a refresh has swapped the snapshot, which they then read', async () => {
      const seen: unknown[] = [];
      snapshots.onRefreshed((slug) => seen.push(snapshots.snapshotFor(slug)));
      store('token', 'tok-before');
      await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

      store('token', 'tok-after', new Date('2026-12-05T11:00:00.000Z'));
      await reload();

      expect(refreshed).toEqual([SLUG]);
      expect(seen).toEqual([{ token: 'tok-after' }]);
    });

    it('tells them once a refresh has dropped the snapshot of an uninstalled plugin', async () => {
      await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

      row = { ...row, uninstalledAt: new Date('2026-12-05T12:00:00.000Z') };
      await reload();

      expect(refreshed).toEqual([SLUG]);
    });

    // The interval re-reads every plugin's secrets, and most find them as
    // they were: a plugin in a separate process is sent them only when they
    // changed (#197).
    it('tells them nothing when the refresh reads the values the snapshot holds', async () => {
      store('token', 'tok-same');
      await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

      await reload();

      expect(refreshed).toEqual([]);
      expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-same' });
    });

    it('tells them nothing when the refresh fails and the snapshot stays', async () => {
      await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

      db.pluginSecret.findMany.mockRejectedValueOnce(new Error('database down'));
      await reload();

      expect(refreshed).toEqual([]);
    });

    it('tells them nothing of a load, nor of a plugin this process did not load', async () => {
      await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });
      snapshots.evict(SLUG);
      await reload('another-plugin');

      expect(refreshed).toEqual([]);
    });

    it('tells them nothing when a later refresh has already settled, so the snapshot did not change', async () => {
      store('token', 'tok-first');
      await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });
      // Changed, so the later refresh, which settles first, has something to tell.
      store('token', 'tok-second', new Date('2026-12-05T11:00:00.000Z'));

      let releaseEarlier: () => void = () => undefined;
      db.pluginSecret.findMany.mockImplementationOnce((async (args: SecretRead) => {
        const seen = readSecrets(args);
        await new Promise<void>((resolve) => {
          releaseEarlier = resolve;
        });

        return seen;
      }) as never);
      const earlier = snapshots.refresh(SLUG);
      await flush();
      await snapshots.refresh(SLUG);
      releaseEarlier();
      await earlier;

      expect(refreshed).toEqual([SLUG]);
    });

    it('stops telling a listener that has left, and keeps telling the others', async () => {
      const left: string[] = [];
      const leave = snapshots.onRefreshed((slug) => left.push(slug));
      await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

      // Each refresh reads a changed secret, so each has something to tell.
      store('token', 'tok-first', new Date('2026-12-05T11:00:00.000Z'));
      await reload();
      leave();
      leave();
      store('token', 'tok-second', new Date('2026-12-05T12:00:00.000Z'));
      await reload();

      expect(left).toEqual([SLUG]);
      expect(refreshed).toEqual([SLUG, SLUG]);
    });

    it('a listener that throws breaks neither the refresh nor the listeners after it', async () => {
      const after: string[] = [];
      snapshots.onRefreshed(() => {
        throw new Error('the listener failed');
      });
      snapshots.onRefreshed((slug) => after.push(slug));
      store('token', 'tok-before');
      await snapshots.prime({ slug: SLUG, pluginId: PLUGIN_ID, manifest: manifestDeclaring('token') });

      store('token', 'tok-after', new Date('2026-12-05T11:00:00.000Z'));
      await snapshots.refresh(SLUG);

      expect(snapshots.snapshotFor(SLUG)).toEqual({ token: 'tok-after' });
      expect(after).toEqual([SLUG]);
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(errorLog).toHaveBeenCalledWith(
        expect.stringContaining('the listener failed'),
        expect.stringContaining('Error: the listener failed'),
      );
    });
  });
});
