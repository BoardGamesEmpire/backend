import type { AuditContextService } from '@bge/actor-context';
import { Action, PluginReleaseChannel, ResourceType } from '@bge/database';
import type { CodedHttpException } from '@bge/i18n';
import { I18nResponseInterceptor } from '@bge/i18n';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import type {
  PluginRegistryCatalog,
  PluginRegistryReadError,
  PluginRegistrySourceService,
  RegistryBrowse,
  RegistryBrowseOutcome,
} from '@bge/plugin-artifacts';
import {
  PluginRegistryIdentityMismatchError,
  PluginRegistryIndexMalformedError,
  PluginRegistrySchemaUnsupportedError,
  PluginRegistryUnreachableError,
} from '@bge/plugin-artifacts';
import type { MockAbilityService } from '@bge/testing';
import { createMockAbilityService, MOCK_ACTING_USER_ID } from '@bge/testing';
import type { ExecutionContext } from '@nestjs/common';
import { RequestMethod } from '@nestjs/common';
import 'reflect-metadata';
import { firstValueFrom, of } from 'rxjs';
import { PluginExceptionFilter } from './filters/plugin-exception.filter';
import { PLUGIN_REGISTRY_SLUG_PARAM_MAX_LENGTH, PluginRegistriesController } from './plugin-registries.controller';
import { canManageEveryPlugin } from './policies/manage-every-plugin.policy';

const SHA = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const release = (version: string, sha256 = SHA) => ({
  version,
  tarballUrl: 'https://registry.example.test/d.tgz',
  sha256,
});

const SOURCE = {
  id: 'src-1',
  slug: 'bge-official',
  name: 'Board Games Empire official registry',
  indexUrl: 'https://registry.example.test/index.json?token=secret#part',
  official: true,
  enabled: true,
  releaseChannels: [],
  addedById: null,
  registrySchemaVersion: 1,
  lastFetchedAt: new Date('2026-12-17T12:00:00.000Z'),
  lastFetchError: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const browse = (overrides: Partial<RegistryBrowse> = {}): RegistryBrowse => ({
  source: SOURCE,
  enabledChannels: ['stable', 'beta'],
  entries: [
    {
      badge: true,
      newest: 'beta',
      releases: [
        { channel: 'stable', enabled: true, release: release('1.2.0') },
        { channel: 'beta', enabled: true, release: release('1.3.0-beta.2', SHA_B) },
      ],
      entry: {
        slug: 'digest',
        displayName: { en: 'Digest', de: 'Zusammenfassung' },
        description: { en: 'Sends a digest.', de: 'Sendet eine Zusammenfassung.' },
        author: { name: 'Someone', githubHandle: 'someone' },
        category: 'notification-channel',
        official: true,
        deprecated: false,
        sourceUrl: 'https://github.example/someone/digest',
        releases: {},
      },
    },
    {
      badge: false,
      newest: null,
      releases: [{ channel: 'dev', enabled: false, release: release('0.1.0') }],
      entry: {
        slug: 'sketch',
        displayName: 'Sketch',
        description: 'A sketch.',
        author: { name: 'Anyone' },
        category: 'storage-driver',
        official: false,
        deprecated: true,
        releases: {},
      },
    },
  ],
  ...overrides,
});

const ACME = {
  ...SOURCE,
  id: 'src-2',
  slug: 'acme',
  name: 'Acme plugins',
  indexUrl: 'https://registry.acme.test/index.json',
  official: false,
  releaseChannels: [PluginReleaseChannel.Beta],
  lastFetchError: 'PLUGIN_REGISTRY_UNREACHABLE:upstream-status',
};

const failed = (error: PluginRegistryReadError): RegistryBrowseOutcome => ({
  kind: 'failed',
  source: ACME,
  enabledChannels: ['beta'],
  error,
});

describe('PluginRegistriesController (#1097)', () => {
  let controller: PluginRegistriesController;
  let catalog: { browse: jest.Mock; browseAll: jest.Mock; listSources: jest.Mock };
  let sources: { add: jest.Mock; remove: jest.Mock; update: jest.Mock };
  let abilityService: MockAbilityService;
  let locale: string | null;

  beforeEach(() => {
    catalog = { browse: jest.fn(), browseAll: jest.fn(), listSources: jest.fn() };
    sources = { add: jest.fn(), remove: jest.fn(), update: jest.fn() };
    abilityService = createMockAbilityService();
    locale = 'de';
    controller = new PluginRegistriesController(
      catalog as unknown as PluginRegistryCatalog,
      sources as unknown as PluginRegistrySourceService,
      abilityService as never,
      { getLocale: () => locale } as unknown as AuditContextService,
      { pluginsRoot: '/plugins', defaultLocale: 'en' } as never,
    );
  });

  afterEach(() => jest.clearAllMocks());

  describe('browse', () => {
    it("maps a browse to the response, with text resolved in the request's locale", async () => {
      catalog.browse.mockResolvedValue(browse());

      const result = await firstValueFrom(controller.entries('bge-official'));

      expect(catalog.browse).toHaveBeenCalledWith('bge-official', MOCK_ACTING_USER_ID);
      // The address is shown without its query, where a token may sit (#1101).
      expect(result.source).toEqual({
        slug: 'bge-official',
        name: 'Board Games Empire official registry',
        official: true,
        enabled: true,
        releaseChannels: null,
        indexUrl: 'https://registry.example.test/index.json',
        registrySchemaVersion: 1,
        lastFetchedAt: SOURCE.lastFetchedAt,
        lastFetchError: null,
      });
      // Channels leave in the form every Prisma enum on this API does.
      expect(result.enabledChannels).toEqual([PluginReleaseChannel.Stable, PluginReleaseChannel.Beta]);
      expect(result.entries[0]).toEqual({
        registrySlug: 'bge-official',
        slug: 'digest',
        displayName: 'Zusammenfassung',
        description: 'Sendet eine Zusammenfassung.',
        author: { name: 'Someone', githubHandle: 'someone' },
        category: 'notification-channel',
        official: true,
        deprecated: false,
        sourceUrl: 'https://github.example/someone/digest',
        homepageUrl: null,
        licenseSpdx: null,
        releases: [
          { version: '1.2.0', channel: PluginReleaseChannel.Stable, sha256: SHA, enabled: true, newest: false },
          { version: '1.3.0-beta.2', channel: PluginReleaseChannel.Beta, sha256: SHA_B, enabled: true, newest: true },
        ],
      });
    });

    it("falls back to the server's default locale when the request names none, and for text with no entry in the request's", async () => {
      catalog.browse.mockResolvedValue(browse());
      locale = null;

      const noLocale = await firstValueFrom(controller.entries('bge-official'));
      expect(noLocale.entries[0].displayName).toBe('Digest');

      locale = 'fr';

      const unlisted = await firstValueFrom(controller.entries('bge-official'));
      expect(unlisted.entries[0].displayName).toBe('Digest');
    });

    it('marks no release newest when none is on an enabled channel, and returns null for each link the entry left out (#1101)', async () => {
      catalog.browse.mockResolvedValue(browse());

      const result = await firstValueFrom(controller.entries('bge-official'));

      expect(result.entries[1]).toMatchObject({
        slug: 'sketch',
        displayName: 'Sketch',
        official: false,
        deprecated: true,
        author: { name: 'Anyone', githubHandle: null },
        sourceUrl: null,
        homepageUrl: null,
        licenseSpdx: null,
        releases: [{ version: '0.1.0', channel: PluginReleaseChannel.Dev, sha256: SHA, enabled: false, newest: false }],
      });
    });

    // The 404 for an unknown registry echoes the slug, so an arbitrarily long
    // path segment must not reach it (#1097).
    it('cuts a registry slug past the cap before the catalog sees it', async () => {
      catalog.browse.mockResolvedValue(browse());

      await firstValueFrom(controller.entries('a'.repeat(PLUGIN_REGISTRY_SLUG_PARAM_MAX_LENGTH + 500)));

      expect(catalog.browse).toHaveBeenCalledWith(
        'a'.repeat(PLUGIN_REGISTRY_SLUG_PARAM_MAX_LENGTH),
        MOCK_ACTING_USER_ID,
      );
    });

    it('cuts a registry slug before a character that crosses the cut (#1173)', async () => {
      catalog.browse.mockResolvedValue(browse());
      const kept = 'a'.repeat(PLUGIN_REGISTRY_SLUG_PARAM_MAX_LENGTH - 1);

      await firstValueFrom(controller.entries(`${kept}😀`));

      expect(catalog.browse).toHaveBeenCalledWith(kept, MOCK_ACTING_USER_ID);
    });

    it('answers an empty list for a registry with no plugins', async () => {
      catalog.browse.mockResolvedValue(browse({ entries: [] }));

      await expect(firstValueFrom(controller.entries('bge-official'))).resolves.toMatchObject({ entries: [] });
    });

    it('never puts the release link in the answer', async () => {
      catalog.browse.mockResolvedValue(browse());

      const result = await firstValueFrom(controller.entries('bge-official'));

      expect(JSON.stringify(result)).not.toContain('tarballUrl');
      expect(JSON.stringify(result)).not.toContain('registry.example.test/d.tgz');
    });
  });

  describe('the read of every registry (#1101)', () => {
    const official = (): RegistryBrowseOutcome => ({ kind: 'read', ...browse() });

    // The app's response interceptor is what translates a `t()` marker on a 200.
    const atTheEdge = async (body: unknown) => {
      const edge = new I18nResponseInterceptor(
        { translate: (key: string, { lang }: { lang: string }) => `${lang}:${key}` } as never,
        { getLocale: () => 'de' } as never,
      );
      const http = { getType: () => 'http' } as ExecutionContext;

      return firstValueFrom(edge.intercept(http, { handle: () => of(body) }));
    };

    it('answers the registries and all their entries, one with the same slug from each', async () => {
      catalog.browseAll.mockResolvedValue([official(), { kind: 'read', ...browse({ source: ACME }) }]);

      const result = await firstValueFrom(controller.allEntries());

      expect(catalog.browseAll).toHaveBeenCalledWith(MOCK_ACTING_USER_ID);
      expect(result.registries).toEqual([
        {
          source: expect.objectContaining({ slug: 'bge-official', releaseChannels: null }),
          enabledChannels: [PluginReleaseChannel.Stable, PluginReleaseChannel.Beta],
          error: null,
        },
        expect.objectContaining({ source: expect.objectContaining({ slug: 'acme' }), error: null }),
      ]);
      expect(result.entries.map((entry) => [entry.registrySlug, entry.slug])).toEqual([
        ['bge-official', 'digest'],
        ['bge-official', 'sketch'],
        ['acme', 'digest'],
        ['acme', 'sketch'],
      ]);
      expect(result.entries[0].displayName).toBe('Zusammenfassung');
    });

    it("reports a failed registry beside the others, with its message in the reader's language", async () => {
      catalog.browseAll.mockResolvedValue([
        official(),
        failed(new PluginRegistryUnreachableError('acme', 'upstream-status', 503)),
      ]);

      const result = await firstValueFrom(controller.allEntries());

      await expect(atTheEdge(result)).resolves.toMatchObject({
        registries: [
          { error: null },
          {
            source: { slug: 'acme', lastFetchError: 'PLUGIN_REGISTRY_UNREACHABLE:upstream-status' },
            enabledChannels: [PluginReleaseChannel.Beta],
            error: {
              code: 'PLUGIN_REGISTRY_UNREACHABLE',
              message: 'de:errors.plugin.registry_unreachable_upstream_status',
              reason: 'upstream-status',
              upstreamStatus: 503,
            },
          },
        ],
        entries: [{ registrySlug: 'bge-official' }, { registrySlug: 'bge-official' }],
      });
    });

    it.each([
      [
        new PluginRegistryUnreachableError('acme', 'timeout', null),
        'PLUGIN_REGISTRY_UNREACHABLE',
        'registry_unreachable_timeout',
        { reason: 'timeout', upstreamStatus: null },
      ],
      [
        new PluginRegistryIndexMalformedError('acme', ['index is not an object']),
        'PLUGIN_REGISTRY_INDEX_MALFORMED',
        'registry_index_malformed',
        {},
      ],
      [
        new PluginRegistryIdentityMismatchError('acme', 'someone-else'),
        'PLUGIN_REGISTRY_IDENTITY_MISMATCH',
        'registry_identity_mismatch',
        { indexSlug: 'someone-else' },
      ],
      [
        new PluginRegistrySchemaUnsupportedError('acme', 2),
        'PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED',
        'registry_schema_unsupported',
        { registrySchemaVersion: 2 },
      ],
    ])('gives %s its code and its own fields, never the issues', async (error, code, key, fields) => {
      catalog.browseAll.mockResolvedValue([failed(error)]);

      const result = await firstValueFrom(controller.allEntries());

      expect(await atTheEdge(result.registries[0].error)).toEqual({
        code,
        message: `de:errors.plugin.${key}`,
        ...fields,
      });
      expect(result.entries).toEqual([]);
    });
  });

  describe('managing the registry sources (#1101)', () => {
    const presented = expect.objectContaining({
      slug: 'acme',
      releaseChannels: [PluginReleaseChannel.Beta],
      indexUrl: 'https://registry.acme.test/index.json',
    });

    it('adds a source by its address as the acting server admin', async () => {
      sources.add.mockResolvedValue(ACME);

      const result = await firstValueFrom(controller.add({ indexUrl: ACME.indexUrl }));

      expect(sources.add).toHaveBeenCalledWith({ actorId: MOCK_ACTING_USER_ID, indexUrl: ACME.indexUrl });
      expect(result).toEqual(presented);
      expect(result).not.toHaveProperty('addedById');
    });

    it('changes a source with the fields sent, and only those', async () => {
      sources.update.mockResolvedValue(ACME);

      await expect(firstValueFrom(controller.update('acme', { releaseChannels: null }))).resolves.toEqual(presented);
      expect(sources.update).toHaveBeenLastCalledWith({
        actorId: MOCK_ACTING_USER_ID,
        registrySlug: 'acme',
        releaseChannels: null,
      });

      await firstValueFrom(controller.update('acme', { enabled: false }));
      expect(sources.update).toHaveBeenLastCalledWith({
        actorId: MOCK_ACTING_USER_ID,
        registrySlug: 'acme',
        enabled: false,
      });
    });

    it('refuses a change that names no field with 400 NOTHING_TO_UPDATE', () => {
      expect.assertions(3);

      try {
        controller.update('acme', {});
      } catch (error) {
        expect((error as CodedHttpException).getStatus()).toBe(400);
        expect((error as CodedHttpException).getResponse()).toMatchObject({ code: 'NOTHING_TO_UPDATE' });
      }

      expect(sources.update).not.toHaveBeenCalled();
    });

    it('removes a source and answers the plugins installed from it', async () => {
      sources.remove.mockResolvedValue({ plugins: [{ slug: 'digest', version: '1.2.0' }] });

      await expect(firstValueFrom(controller.remove('acme'))).resolves.toEqual({
        plugins: [{ slug: 'digest', version: '1.2.0' }],
      });
      expect(sources.remove).toHaveBeenCalledWith({ actorId: MOCK_ACTING_USER_ID, registrySlug: 'acme' });
    });

    it('cuts a registry slug past the cap on PATCH and DELETE, as the entries route does', async () => {
      const long = 'a'.repeat(200);
      const cut = 'a'.repeat(PLUGIN_REGISTRY_SLUG_PARAM_MAX_LENGTH);
      sources.update.mockResolvedValue(ACME);
      sources.remove.mockResolvedValue({ plugins: [] });

      await firstValueFrom(controller.update(long, { enabled: true }));
      await firstValueFrom(controller.remove(long));

      expect(sources.update).toHaveBeenCalledWith(expect.objectContaining({ registrySlug: cut }));
      expect(sources.remove).toHaveBeenCalledWith(expect.objectContaining({ registrySlug: cut }));
    });
  });

  describe('list', () => {
    it('lists the registry sources by their own fields, their address without its query (#1101)', async () => {
      catalog.listSources.mockResolvedValue([SOURCE]);

      const result = await firstValueFrom(controller.list());

      expect(catalog.listSources).toHaveBeenCalledWith(MOCK_ACTING_USER_ID);
      // An object, like the plugin activity list, so a field can join it later.
      expect(result).toEqual({
        sources: [
          {
            slug: 'bge-official',
            name: 'Board Games Empire official registry',
            official: true,
            enabled: true,
            releaseChannels: null,
            indexUrl: 'https://registry.example.test/index.json',
            registrySchemaVersion: 1,
            lastFetchedAt: SOURCE.lastFetchedAt,
            lastFetchError: null,
          },
        ],
      });
      expect(JSON.stringify(result)).not.toContain('secret');
    });

    it("shows a source's own release channels, and that it is switched off (#1101)", async () => {
      catalog.listSources.mockResolvedValue([{ ...SOURCE, enabled: false, releaseChannels: ['Beta'] }]);

      const { sources } = await firstValueFrom(controller.list());

      expect(sources[0]).toMatchObject({ enabled: false, releaseChannels: [PluginReleaseChannel.Beta] });
    });
  });

  // The spec builds the class directly, so a dropped decorator would change
  // nothing above. These read the metadata instead.
  describe('gate and wiring', () => {
    const gateOf = (route: 'add' | 'allEntries' | 'entries' | 'list' | 'remove' | 'update') =>
      Reflect.getMetadata(CHECK_POLICIES_KEY, PluginRegistriesController.prototype[route]) as
        Array<(ability: AppAbility) => boolean> | undefined;

    it.each(['list', 'allEntries', 'entries'] as const)('gates %s on manage:Plugin', (route) => {
      const handlers = gateOf(route);
      expect(handlers).toHaveLength(1);

      const can = jest.fn().mockReturnValue(true);
      handlers?.[0]({ can } as unknown as AppAbility);

      expect(can).toHaveBeenCalledWith(Action.manage, ResourceType.Plugin);
    });

    // A registry source is the whole server's, and a removal lists every plugin
    // installed from it, so managing one plugin is not enough (#1101).
    it.each(['add', 'update', 'remove'] as const)('gates %s on managing every plugin (#1101)', (route) => {
      expect(gateOf(route)).toEqual([canManageEveryPlugin]);
    });

    it('attaches PoliciesGuard and the plugin exception filter at the class level', () => {
      expect(Reflect.getMetadata('__guards__', PluginRegistriesController)).toContain(PoliciesGuard);
      expect(Reflect.getMetadata('__exceptionFilters__', PluginRegistriesController)).toContain(PluginExceptionFilter);
    });

    it.each([
      ['list', RequestMethod.GET, '/'],
      ['allEntries', RequestMethod.GET, 'entries'],
      ['entries', RequestMethod.GET, ':registrySlug/entries'],
      ['add', RequestMethod.POST, '/'],
      ['update', RequestMethod.PATCH, ':registrySlug'],
      ['remove', RequestMethod.DELETE, ':registrySlug'],
    ] as const)('binds %s under /plugin-registries', (route, method, path) => {
      expect(Reflect.getMetadata('path', PluginRegistriesController)).toBe('plugin-registries');
      expect(Reflect.getMetadata('method', PluginRegistriesController.prototype[route])).toBe(method);
      expect(Reflect.getMetadata('path', PluginRegistriesController.prototype[route])).toBe(path);
    });
  });
});
