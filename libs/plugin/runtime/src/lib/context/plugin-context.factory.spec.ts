import type { Actor, AuditContextService } from '@bge/actor-context';
import { PluginActivityCounter } from '@bge/database';
import type { SafeHttpRequestOptions, SecureHttpService } from '@bge/secure-http';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { PluginActivityRecorder } from '../activity/plugin-activity.recorder';
import type { PluginConfigService } from '../config/plugin-config.service';
import { PluginEmitNotDeclaredError } from '../loader/loader.errors';
import type { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import { PluginContextFactory } from './plugin-context.factory';
import type { PluginUnitSettingsReader } from './plugin-unit-settings.reader';

describe('PluginContextFactory', () => {
  const slug = 'acme.demo-sink';
  const pluginId = 'plugin-1';
  const installedAt = new Date('2026-01-01T00:00:00.000Z');
  const declaredEvent = `plugin.${slug}.digest-sent`;

  let emitter: jest.Mocked<Pick<EventEmitter2, 'emit'>>;
  let configService: jest.Mocked<Pick<PluginConfigService, 'snapshotFor'>>;
  let secretSnapshots: jest.Mocked<Pick<PluginSecretSnapshotService, 'snapshotFor'>>;
  let auditContext: jest.Mocked<Pick<AuditContextService, 'getActor'>>;
  let secureHttp: { request: jest.Mock };
  let recorder: jest.Mocked<Pick<PluginActivityRecorder, 'record'>>;
  let unitSettings: jest.Mocked<Pick<PluginUnitSettingsReader, 'config' | 'secrets'>>;
  let factory: PluginContextFactory;

  const manifest = (emits: readonly string[], outboundDomains: readonly string[] = []): PluginManifest =>
    ({
      events: { subscribes: [], emits: [...emits] },
      network: { outboundDomains: [...outboundDomains] },
    }) as unknown as PluginManifest;

  beforeEach(() => {
    emitter = { emit: jest.fn() } as unknown as jest.Mocked<Pick<EventEmitter2, 'emit'>>;
    configService = {
      snapshotFor: jest.fn().mockReturnValue(Object.freeze({ apiKey: 'k' })),
    } as unknown as jest.Mocked<Pick<PluginConfigService, 'snapshotFor'>>;
    secretSnapshots = { snapshotFor: jest.fn().mockReturnValue(Object.freeze({ token: 't' })) };
    auditContext = { getActor: jest.fn().mockReturnValue(null) } as unknown as jest.Mocked<
      Pick<AuditContextService, 'getActor'>
    >;
    secureHttp = {
      request: jest.fn().mockResolvedValue({
        status: 200,
        statusText: 'OK',
        headers: {},
        setCookie: [],
        body: new ArrayBuffer(0),
        finalUrl: 'https://api.one.example/',
        redirectCount: 0,
      }),
    };

    recorder = { record: jest.fn() };
    unitSettings = {
      config: jest.fn().mockResolvedValue(Object.freeze({ channel: 'household-room' })),
      secrets: jest.fn().mockResolvedValue(Object.freeze({ token: 'households' })),
    };

    factory = new PluginContextFactory(
      emitter as unknown as EventEmitter2,
      configService as unknown as PluginConfigService,
      secretSnapshots as unknown as PluginSecretSnapshotService,
      auditContext as unknown as AuditContextService,
      secureHttp as unknown as SecureHttpService,
      recorder as unknown as PluginActivityRecorder,
      unitSettings as unknown as PluginUnitSettingsReader,
    );
  });

  it('closes the context over the plugin identity', () => {
    const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });

    expect(context.pluginId).toBe(pluginId);
    expect(context.slug).toBe(slug);
  });

  // Read on every call, so a reload reaches a plugin that holds its context
  // from load time (#581).
  it('hands the plugin its own server secrets, apart from its settings, on every call (#581)', () => {
    const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });

    expect(context.secrets.current()).toEqual({ token: 't' });
    secretSnapshots.snapshotFor.mockReturnValue(Object.freeze({ token: 'rotated' }));
    expect(context.secrets.current()).toEqual({ token: 'rotated' });
    expect(secretSnapshots.snapshotFor).toHaveBeenCalledWith(slug);
    expect(context.config.current()).toEqual({ apiKey: 'k' });
  });

  // The reader judges the acting unit and refuses one that is not served; the
  // context only hands it this plugin's identity (#581, #228).
  it("reads the acting unit's settings and secrets under this plugin's identity (#581, #228)", async () => {
    const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });

    await expect(context.config.unit()).resolves.toEqual({ channel: 'household-room' });
    await expect(context.secrets.unit()).resolves.toEqual({ token: 'households' });
    expect(unitSettings.config).toHaveBeenCalledWith(slug, pluginId);
    expect(unitSettings.secrets).toHaveBeenCalledWith(slug, pluginId);
  });

  describe('events', () => {
    let warn: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      warn.mockRestore();
    });

    it('emits manifest-declared events through the host emitter', () => {
      const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });
      const payload = { digestId: 'd-1' };

      context.events.emit(declaredEvent, payload);

      expect(emitter.emit).toHaveBeenCalledWith(declaredEvent, payload);
    });

    it('throws PluginEmitNotDeclaredError for an undeclared event and emits nothing', () => {
      const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });

      expect(() => context.events.emit(`plugin.${slug}.other-event`, {})).toThrow(PluginEmitNotDeclaredError);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('rejects lifecycle routing keys — they are never in a manifest allowlist', () => {
      const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });

      expect(() => context.events.emit('plugin.installed', {})).toThrow(PluginEmitNotDeclaredError);
    });

    it('snapshots the allowlist at construction: later manifest mutation cannot widen it', () => {
      const mutable = manifest([declaredEvent]);
      const context = factory.create({ pluginId, slug, installedAt, manifest: mutable });

      (mutable.events.emits as string[]).push(`plugin.${slug}.smuggled`);

      expect(() => context.events.emit(`plugin.${slug}.smuggled`, {})).toThrow(PluginEmitNotDeclaredError);
    });

    it('counts a declared emit under the event name (#67)', () => {
      const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });

      context.events.emit(declaredEvent, {});

      expect(recorder.record.mock.calls).toEqual([
        [{ pluginId, installedAt, slug, counter: PluginActivityCounter.Emit, label: declaredEvent, failed: false }],
      ]);
    });

    // The refused event name is the plugin's own string, so it is not a
    // label: the refusal carries a fixed reason (#67).
    it('counts an undeclared emit as a refusal and still throws (#67)', () => {
      const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });

      expect(() => context.events.emit(`plugin.${slug}.other-event`, {})).toThrow(PluginEmitNotDeclaredError);
      expect(recorder.record.mock.calls).toEqual([
        [
          {
            pluginId,
            installedAt,
            slug,
            counter: PluginActivityCounter.Refusal,
            label: 'undeclared_emit',
            failed: false,
          },
        ],
      ]);
    });

    // The log line is the one place the refused name appears (#67).
    it('logs an undeclared emit with the plugin slug and the event name (#67)', () => {
      const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });

      expect(() => context.events.emit(`plugin.${slug}.other-event`, {})).toThrow(PluginEmitNotDeclaredError);
      expect(warn).toHaveBeenCalledTimes(1);

      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain(slug);
      expect(line).toContain('undeclared_emit');
      expect(line).toContain(`plugin.${slug}.other-event`);
    });

    // A plugin emitting an undeclared event in a loop must not flood the log;
    // each refusal still counts (#67).
    it('logs an undeclared event name once, and counts every refusal (#67)', () => {
      const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });

      for (let i = 0; i < 3; i += 1) {
        expect(() => context.events.emit(`plugin.${slug}.other-event`, {})).toThrow(PluginEmitNotDeclaredError);
      }

      expect(() => context.events.emit(`plugin.${slug}.third-event`, {})).toThrow(PluginEmitNotDeclaredError);

      expect(warn).toHaveBeenCalledTimes(2);
      expect(String(warn.mock.calls[1][0])).toContain(`plugin.${slug}.third-event`);
      expect(recorder.record).toHaveBeenCalledTimes(4);
    });

    it('logs nothing for a declared emit (#67)', () => {
      const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });

      context.events.emit(declaredEvent, {});

      expect(warn).not.toHaveBeenCalled();
    });

    // A listener that throws synchronously reaches the plugin as it did
    // before; the emit still counts, once, as failed (#67).
    it('counts an emit a listener throws on as failed, and rethrows the error as it is (#67)', () => {
      const boom = new Error('a listener failed');
      emitter.emit.mockImplementation(() => {
        throw boom;
      });
      const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([declaredEvent]) });

      expect(() => context.events.emit(declaredEvent, {})).toThrow(boom);
      expect(recorder.record.mock.calls).toEqual([
        [{ pluginId, installedAt, slug, counter: PluginActivityCounter.Emit, label: declaredEvent, failed: true }],
      ]);
    });
  });

  describe('config', () => {
    it('reads the current snapshot for this plugin on every access', () => {
      const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([]) });

      expect(context.config.current()).toEqual({ apiKey: 'k' });
      expect(configService.snapshotFor).toHaveBeenCalledWith(slug);
    });
  });

  describe('actor', () => {
    describe('actor', () => {
      it('exposes a projected, frozen view of the CLS actor rather than the CLS object', () => {
        const actor: Actor = {
          kind: 'plugin',
          pluginId,
          unit: { scopeType: 'Server' },
          trigger: { kind: 'system', reason: 'test' },
        };
        auditContext.getActor.mockReturnValue(actor);

        const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([]) });
        const view = context.actor.current();

        expect(view).toEqual({
          kind: 'plugin',
          pluginId,
          unit: { scopeType: 'Server' },
          trigger: { kind: 'system', reason: 'test' },
        });
        expect(view).not.toBe(actor);
        expect(Object.isFrozen(view)).toBe(true);
      });

      it('returns null when no actor is populated', () => {
        auditContext.getActor.mockReturnValue(null);

        const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([]) });

        expect(context.actor.current()).toBeNull();
      });
    });
  });

  describe('http', () => {
    // Each context closes over its own plugin manifest's outbound domains, so
    // one plugin's declaration never lets another out (#1083).
    it("gives each plugin an http client held to its own plugin manifest's hosts (#1083)", async () => {
      const one = factory.create({ pluginId, slug, installedAt, manifest: manifest([], ['api.one.example']) });
      const two = factory.create({
        pluginId: 'plugin-2',
        installedAt,
        slug: 'other-sink',
        manifest: manifest([], ['api.two.example']),
      });

      await one.http.fetch('https://api.one.example/', { method: 'GET', headers: {} });
      await two.http.fetch('https://api.two.example/', { method: 'GET', headers: {} });

      const [allowOne, allowTwo] = secureHttp.request.mock.calls.map(
        ([, options]) => (options as SafeHttpRequestOptions).allowHost as (hostname: string, port: number) => boolean,
      );
      expect([allowOne('api.one.example', 443), allowOne('api.two.example', 443)]).toEqual([true, false]);
      expect([allowTwo('api.two.example', 443), allowTwo('api.one.example', 443)]).toEqual([true, false]);
    });

    it("reads the hosts the server's settings hold on each fetch, from the manifest it was given (#1293)", async () => {
      const declaring = {
        ...manifest([]),
        network: { outboundDomains: [{ setting: 'address' }] },
        config: { server: { schema: { properties: { address: { type: 'string', format: 'uri' } } }, secrets: [] } },
      } as unknown as PluginManifest;
      const context = factory.create({ pluginId, slug, installedAt, manifest: declaring });
      const allowedAfter = async (settings: Record<string, unknown>): Promise<boolean[]> => {
        configService.snapshotFor.mockReturnValue(Object.freeze(settings));
        await context.http.fetch('http://nas:8000/', { method: 'GET', headers: {} });
        const { allowHost } = secureHttp.request.mock.lastCall[1] as Required<SafeHttpRequestOptions>;

        return [allowHost('nas', 8000), allowHost('added.example.com', 443)];
      };

      await expect(allowedAfter({})).resolves.toEqual([false, false]);
      await expect(allowedAfter({ address: 'http://nas:8000' })).resolves.toEqual([true, false]);
      expect(configService.snapshotFor).toHaveBeenCalledWith(slug);

      // A manifest object changed after the load must not widen the hosts.
      declaring.network.outboundDomains.push('added.example.com');
      await expect(allowedAfter({ address: 'http://nas:8000' })).resolves.toEqual([true, false]);
    });

    it("counts the http client's calls against its own plugin (#67)", async () => {
      const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([], ['api.one.example']) });

      await context.http.fetch('https://api.one.example/', { method: 'GET', headers: {} });

      expect(recorder.record).toHaveBeenCalledTimes(1);
      expect(recorder.record).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginId,
          installedAt,
          slug,
          counter: PluginActivityCounter.OutboundCall,
          label: 'api.one.example',
          failed: false,
        }),
      );
    });
  });

  describe('logger', () => {
    it('binds the plugin slug into the log context and maps info to log', () => {
      const debugSpy = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      try {
        const context = factory.create({ pluginId, slug, installedAt, manifest: manifest([]) });

        context.logger.debug('d');
        context.logger.info('i');
        context.logger.warn('w');
        context.logger.error('e');

        expect(debugSpy).toHaveBeenCalledWith('d');
        expect(logSpy).toHaveBeenCalledWith('i');
        expect(warnSpy).toHaveBeenCalledWith('w');
        expect(errorSpy).toHaveBeenCalledWith('e');
      } finally {
        debugSpy.mockRestore();
        logSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });
});
