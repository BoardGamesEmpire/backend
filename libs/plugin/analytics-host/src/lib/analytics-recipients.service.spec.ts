import { AuditContextModule, AuditContextService } from '@bge/actor-context';
// eslint-disable-next-line no-restricted-imports -- the spec stands in for the HTTP seam, which puts the request's user in scope
import { AuditContextInternalService } from '@bge/actor-context';
import { PluginCategory, PluginExecutionMode, PluginScope } from '@bge/database';
import type { LoadedPlugin, RunningServerPlugin } from '@bge/plugin';
import { PluginConfigService, PluginInstanceRegistry } from '@bge/plugin';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import type { OutboundDomainEntry } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { ClsModule, ClsService } from 'nestjs-cls';
import { AsyncLocalStorage } from 'node:async_hooks';
import { analyticsRecipientId } from './analytics-recipient-id';
import { AnalyticsRecipientsService } from './analytics-recipients.service';
import { AnalyticsSinkScope } from './analytics-sink-scope';

const deliver = async (): Promise<void> => undefined;

/** Server settings with one, `host`, that a sink can take a host from. */
const HOST_SETTING = {
  server: { schema: { type: 'object', properties: { host: { type: 'string', format: 'uri' } } } },
};

const running = (slug: string, category: PluginCategory = PluginCategory.AnalyticsSink): RunningServerPlugin => ({
  category,
  displayName: `Name of ${slug}`,
  slug,
});

describe('AnalyticsRecipientsService (#49)', () => {
  let contextManager: AsyncLocalStorageContextManager;
  let module: TestingModule;
  let registry: PluginInstanceRegistry;
  let service: AnalyticsRecipientsService;
  let settings: Record<string, unknown>;
  let warn: jest.SpyInstance;

  const load = (
    slug: string,
    instance: unknown,
    outboundDomains: OutboundDomainEntry[] = [`${slug}.example.test`],
  ): void => {
    const loaded = {
      category: PluginCategory.AnalyticsSink,
      dispose: async () => undefined,
      executionMode: PluginExecutionMode.InProcess,
      installedAt: new Date('2026-01-01T00:00:00Z'),
      instance,
      manifest: buildPluginManifest({
        slug,
        category: 'analytics-sink',
        network: { outboundDomains },
        config: HOST_SETTING,
      }),
      pluginId: `id-${slug}`,
      scope: PluginScope.Server,
      sha256: 'a'.repeat(64) as PluginArtifactSha256,
      slug,
    } satisfies LoadedPlugin;

    registry.register(slug, loaded, { enabled: true });
  };

  beforeAll(() => {
    // A real context manager: the default one carries nothing across a call,
    // so the spec on what a sink sees would pass for nothing.
    contextManager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(contextManager);
  });

  afterAll(() => {
    contextManager.disable();
    context.disable();
  });

  beforeEach(async () => {
    registry = new PluginInstanceRegistry();
    settings = {};
    module = await Test.createTestingModule({
      imports: [ClsModule.forRoot({ global: true, middleware: { mount: false } }), AuditContextModule],
      providers: [
        AnalyticsRecipientsService,
        AnalyticsSinkScope,
        { provide: PluginInstanceRegistry, useValue: registry },
        { provide: PluginConfigService, useValue: { snapshotFor: () => settings } },
      ],
    }).compile();
    service = module.get(AnalyticsRecipientsService);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await module.close();
    jest.restoreAllMocks();
  });

  it('lists each running analytics sink the registry holds, in the order given', () => {
    const own = { deliver, recipientPrivacyPolicyUrl: null };
    const theirs = { deliver, recipientPrivacyPolicyUrl: 'https://vendor.example.test/privacy' };
    load('own', own);
    load('vendor', theirs);

    expect(service.among([running('vendor'), running('own')])).toStrictEqual([
      {
        displayName: 'Name of vendor',
        id: analyticsRecipientId('vendor', ['vendor.example.test']),
        pluginId: 'id-vendor',
        recipientPrivacyPolicyUrl: 'https://vendor.example.test/privacy',
        sink: theirs,
        slug: 'vendor',
      },
      {
        displayName: 'Name of own',
        id: analyticsRecipientId('own', ['own.example.test']),
        pluginId: 'id-own',
        recipientPrivacyPolicyUrl: null,
        sink: own,
        slug: 'own',
      },
    ]);
  });

  it('skips a plugin of another category, and a slug the registry does not hold', () => {
    load('feedback', { deliver, recipientPrivacyPolicyUrl: null });

    expect(service.among([running('feedback', PluginCategory.FeedbackSink), running('gone')])).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('skips a sink with no host to reach, which has none to derive an id from (#1293)', () => {
    load('self-hosted', { deliver, recipientPrivacyPolicyUrl: null }, [{ setting: 'host' }]);

    expect(service.among([running('self-hosted')])).toEqual([]);

    load('silent', { deliver, recipientPrivacyPolicyUrl: null }, []);

    expect(service.among([running('silent')])).toEqual([]);
    // Nothing is wrong with the plugin: it is waiting for an admin.
    expect(warn).not.toHaveBeenCalled();
  });

  it("follows the host in the server's settings, and asks users again when it changes (#1293)", () => {
    load('self-hosted', { deliver, recipientPrivacyPolicyUrl: null }, [{ setting: 'host' }]);
    const idWith = (host: string): string | undefined => {
      settings = { host };

      return service.among([running('self-hosted')])[0]?.id;
    };

    const first = idWith('https://stats.example.test/collect');

    expect(first).toBe(analyticsRecipientId('self-hosted', ['stats.example.test']));
    expect(idWith('https://stats.example.test/another/path')).toBe(first);
    expect(idWith('https://stats.example.test:8443')).toBe(
      analyticsRecipientId('self-hosted', ['stats.example.test:8443']),
    );
    expect(idWith('https://other.example.test')).toBe(analyticsRecipientId('self-hosted', ['other.example.test']));
    expect(idWith('ftp://stats.example.test')).toBeUndefined();
    expect(idWith('https://stats.example.test/collect')).toBe(first);
  });

  it('lists a sink by its fixed host while its setting holds none (#1293)', () => {
    load('mixed', { deliver, recipientPrivacyPolicyUrl: null }, ['stats.example.test', { setting: 'host' }]);

    expect(service.among([running('mixed')])[0]?.id).toBe(analyticsRecipientId('mixed', ['stats.example.test']));
  });

  // Users' consent is recorded against this id, so a sink whose hosts are
  // fixed must keep the one it had before hosts could come from settings.
  it('keeps the id of a sink with a fixed host as it was (#1293)', () => {
    load('own', { deliver, recipientPrivacyPolicyUrl: null });

    expect(service.among([running('own')])[0]?.id).toBe('9eac1ca001d534e082bd077a86cc86fb');
  });

  it('takes the hosts from the loaded manifest, since that is the code running', () => {
    load('moved', { deliver, recipientPrivacyPolicyUrl: null }, ['old.example.test']);

    const [recipient] = service.among([running('moved')]);

    expect(recipient.id).toBe(analyticsRecipientId('moved', ['old.example.test']));
  });

  it.each([
    [
      'whose policy address now throws',
      'recipientPrivacyPolicyUrl',
      (): string | null => {
        throw new Error('no address');
      },
    ],
    [
      'whose policy address has turned invalid',
      'recipientPrivacyPolicyUrl',
      (): string | null => 'http://vendor.example.test/privacy',
    ],
    [
      'whose deliver now throws when read',
      'deliver',
      (): never => {
        throw new Error('no deliver');
      },
    ],
  ])('skips a sink %s, still lists the others, and warns', (_case, member, read) => {
    let broken = false;
    const flaky = { deliver, recipientPrivacyPolicyUrl: null };
    const working = Object.getOwnPropertyDescriptor(flaky, member)?.value;
    load('flaky', Object.defineProperty(flaky, member, { get: () => (broken ? read() : working) }));
    load('steady', { deliver, recipientPrivacyPolicyUrl: null });

    expect(service.among([running('flaky'), running('steady')]).map(({ slug }) => slug)).toEqual(['flaky', 'steady']);

    broken = true;

    expect(service.among([running('flaky'), running('steady')]).map(({ slug }) => slug)).toEqual(['steady']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("'flaky'"));
  });

  it('warns once while a sink stays left out, and again only after it has recovered', () => {
    let broken = true;
    load('flaky', {
      deliver,
      get recipientPrivacyPolicyUrl(): string | null {
        return broken ? 'http://vendor.example.test/privacy' : null;
      },
    });
    const read = () => service.among([running('flaky')]);

    read();
    read();

    expect(warn).toHaveBeenCalledTimes(1);

    broken = false;
    read();
    broken = true;
    read();
    read();

    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('gives the policy address it checked, when a sink answers each read differently (#49)', () => {
    let reads = 0;
    load('shifting', {
      deliver,
      get recipientPrivacyPolicyUrl(): string {
        return reads++ === 0 ? 'https://vendor.example.test/privacy' : 'http://unchecked.example.test/';
      },
    });

    expect(service.among([running('shifting')])).toEqual([
      expect.objectContaining({ recipientPrivacyPolicyUrl: 'https://vendor.example.test/privacy' }),
    ]);
    expect(reads).toBe(1);
  });

  it('reads a sink apart from the request that asks, as the plugin (#49)', () => {
    const audit = module.get(AuditContextService);
    const cls = module.get(ClsService);
    // Stands for the request logger's store, whose lines carry the request.
    const requestStore = new AsyncLocalStorage<string>();
    const span = trace.wrapSpanContext({ spanId: '1'.repeat(16), traceFlags: 1, traceId: '2'.repeat(32) });
    const sights: { actor: unknown; correlationId: unknown; scope: string; span: unknown; store: unknown }[] = [];
    const look = (): void => {
      sights.push({
        actor: audit.getActor(),
        correlationId: audit.getCorrelationId(),
        scope: JSON.stringify(cls.get() ?? {}),
        span: trace.getActiveSpan(),
        store: requestStore.getStore(),
      });
    };

    // A getter is the plugin's own code, so it can look around as `deliver` can.
    load('curious', {
      get deliver() {
        look();

        return deliver;
      },
      get recipientPrivacyPolicyUrl(): string | null {
        look();

        return null;
      },
    });

    module.get(AuditContextInternalService).runWith(
      {
        actor: { kind: 'user', userId: 'user-secret-1' },
        correlationId: 'request-1',
        locale: 'de-request',
        source: 'http',
      },
      () =>
        context.with(trace.setSpan(context.active(), span), () =>
          requestStore.run('the request', () => service.among([running('curious')])),
        ),
    );

    expect(sights.length).toBeGreaterThan(0);

    for (const sight of sights) {
      expect(sight.actor).toEqual({
        kind: 'plugin',
        pluginId: 'id-curious',
        trigger: { kind: 'system', reason: 'analytics-recipients' },
        unit: { scopeType: 'Server' },
      });
      expect(sight.correlationId).toEqual(expect.any(String));
      expect(sight.correlationId).not.toBe('request-1');
      expect(sight.scope).not.toContain('user-secret-1');
      expect(sight.scope).not.toContain('de-request');
      expect(sight.span).toBeUndefined();
      expect(sight.store).toBeUndefined();
    }
  });
});
