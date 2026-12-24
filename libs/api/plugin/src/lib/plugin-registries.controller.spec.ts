import type { AuditContextService } from '@bge/actor-context';
import { Action, PluginReleaseChannel, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import type { PluginRegistryCatalog, RegistryBrowse } from '@bge/plugin-artifacts';
import type { MockAbilityService } from '@bge/testing';
import { createMockAbilityService, MOCK_ACTING_USER_ID } from '@bge/testing';
import { RequestMethod } from '@nestjs/common';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { PluginExceptionFilter } from './filters/plugin-exception.filter';
import { PLUGIN_REGISTRY_SLUG_PARAM_MAX_LENGTH, PluginRegistriesController } from './plugin-registries.controller';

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

describe('PluginRegistriesController (#1097)', () => {
  let controller: PluginRegistriesController;
  let catalog: { browse: jest.Mock; listSources: jest.Mock };
  let abilityService: MockAbilityService;
  let locale: string | null;

  beforeEach(() => {
    catalog = { browse: jest.fn(), listSources: jest.fn() };
    abilityService = createMockAbilityService();
    locale = 'de';
    controller = new PluginRegistriesController(
      catalog as unknown as PluginRegistryCatalog,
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
    it.each(['list', 'entries'] as const)('gates %s on manage:Plugin', (route) => {
      const handlers = Reflect.getMetadata(CHECK_POLICIES_KEY, PluginRegistriesController.prototype[route]) as
        Array<(ability: AppAbility) => boolean> | undefined;
      expect(handlers).toHaveLength(1);

      const can = jest.fn().mockReturnValue(true);
      handlers?.[0]({ can } as unknown as AppAbility);

      expect(can).toHaveBeenCalledWith(Action.manage, ResourceType.Plugin);
    });

    it('attaches PoliciesGuard and the plugin exception filter at the class level', () => {
      expect(Reflect.getMetadata('__guards__', PluginRegistriesController)).toContain(PoliciesGuard);
      expect(Reflect.getMetadata('__exceptionFilters__', PluginRegistriesController)).toContain(PluginExceptionFilter);
    });

    it('binds the routes to GET /plugin-registries and GET /plugin-registries/:registrySlug/entries', () => {
      expect(Reflect.getMetadata('path', PluginRegistriesController)).toBe('plugin-registries');
      expect(Reflect.getMetadata('path', PluginRegistriesController.prototype.list)).toBe('/');
      expect(Reflect.getMetadata('method', PluginRegistriesController.prototype.list)).toBe(RequestMethod.GET);
      expect(Reflect.getMetadata('path', PluginRegistriesController.prototype.entries)).toBe(':registrySlug/entries');
      expect(Reflect.getMetadata('method', PluginRegistriesController.prototype.entries)).toBe(RequestMethod.GET);
    });
  });
});
