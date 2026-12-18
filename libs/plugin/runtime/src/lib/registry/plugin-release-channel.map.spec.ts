import { PluginReleaseChannel } from '@bge/database';
import { PLUGIN_RELEASE_CHANNELS } from '@boardgamesempire/plugin-manifest';
import { MANIFEST_RELEASE_CHANNEL_TO_PRISMA, PRISMA_RELEASE_CHANNEL_TO_MANIFEST } from './plugin-release-channel.map';

describe('MANIFEST_RELEASE_CHANNEL_TO_PRISMA (#1097)', () => {
  it('maps every manifest release channel (total over PLUGIN_RELEASE_CHANNELS)', () => {
    expect(Object.keys(MANIFEST_RELEASE_CHANNEL_TO_PRISMA).sort()).toEqual([...PLUGIN_RELEASE_CHANNELS].sort());
  });

  it('is a bijection onto the Prisma PluginReleaseChannel enum — none unmapped, none reused', () => {
    const mapped = Object.values(MANIFEST_RELEASE_CHANNEL_TO_PRISMA);
    const enumValues = Object.values(PluginReleaseChannel);

    expect([...mapped].sort()).toEqual([...enumValues].sort());
    expect(new Set(mapped).size).toBe(mapped.length);
  });

  it('has the same cardinality on both surfaces (guards a silent add to one side)', () => {
    expect(PLUGIN_RELEASE_CHANNELS).toHaveLength(Object.values(PluginReleaseChannel).length);
  });

  it('round-trips manifest → prisma → manifest for every release channel', () => {
    for (const channel of PLUGIN_RELEASE_CHANNELS) {
      expect(PRISMA_RELEASE_CHANNEL_TO_MANIFEST[MANIFEST_RELEASE_CHANNEL_TO_PRISMA[channel]]).toBe(channel);
    }
  });
});
