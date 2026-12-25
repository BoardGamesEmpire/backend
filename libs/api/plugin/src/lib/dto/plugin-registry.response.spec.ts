import { PluginReleaseChannel } from '@bge/database';
import { DECORATORS } from '@nestjs/swagger';
import 'reflect-metadata';
import {
  PluginRegistryEntryResponseDto,
  PluginRegistryReleaseDto,
  PluginRegistrySourceListResponseDto,
  PluginRegistrySourceResponseDto,
} from './plugin-registry.response';

describe('plugin registry responses (#1097)', () => {
  const property = (target: object, key: string): Record<string, unknown> =>
    Reflect.getMetadata(DECORATORS.API_MODEL_PROPERTIES, target, key) as Record<string, unknown>;

  // The coordinator's rule: a Prisma enum goes out in its own form, so a client
  // reads one vocabulary for the settings, a plugin's latest known channel and
  // a browse.
  it('documents every release channel in the form the Prisma enum has, as the settings do', () => {
    const release = property(PluginRegistryReleaseDto.prototype, 'channel');
    const channels = property(PluginRegistrySourceResponseDto.prototype, 'releaseChannels');

    // Swagger keeps an enum's values, not the object.
    expect(release['enum']).toEqual(['Dev', 'Beta', 'Stable']);
    expect(release['enumName']).toBe('PluginReleaseChannel');
    expect(channels['items']).toEqual({ type: 'string', enum: ['Dev', 'Beta', 'Stable'] });
    expect(channels['isArray']).toBe(true);
    expect(Object.values(PluginReleaseChannel)).toEqual(['Dev', 'Beta', 'Stable']);
  });

  it('documents the list of registries as an object holding its sources, as the plugin activity list does', () => {
    const sources = property(PluginRegistrySourceListResponseDto.prototype, 'sources');

    expect(sources['type']).toBe(PluginRegistrySourceResponseDto);
    expect(sources['isArray']).toBe(true);
  });

  it('documents an entry as holding a list of releases (#1101)', () => {
    const releases = property(PluginRegistryEntryResponseDto.prototype, 'releases');

    expect(releases['type']).toBe(PluginRegistryReleaseDto);
    expect(releases['isArray']).toBe(true);
  });

  it("documents a source's release channels as null when it follows the server's (#1101)", () => {
    expect(property(PluginRegistrySourceResponseDto.prototype, 'releaseChannels')['nullable']).toBe(true);
  });
});
