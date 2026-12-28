import { PluginReleaseChannel } from '@bge/database';
import { channelsFor, inStoredOrder, sameChannels } from './accepted-channels';

const { Stable, Beta, Dev } = PluginReleaseChannel;

describe('channelsFor (#1099)', () => {
  it("adds a plugin's extra channels to its registry source's own set (#1099)", () => {
    expect(channelsFor({ releaseChannels: [Stable] }, ['dev'], [Beta])).toEqual(['stable', 'beta']);
  });

  it("adds them to the server's set for a source with none, and for no registry (#1099)", () => {
    expect(channelsFor({ releaseChannels: [] }, ['stable'], [Dev])).toEqual(['stable', 'dev']);
    expect(channelsFor(null, ['stable'], [Dev])).toEqual(['stable', 'dev']);
  });

  it('names no channel twice and keeps them stable first, whatever order they came in (#1099)', () => {
    expect(channelsFor(null, ['beta', 'stable'], [Dev, Beta, Stable])).toEqual(['stable', 'beta', 'dev']);
    expect(channelsFor({ releaseChannels: [Dev, Beta] }, ['stable'], [Stable])).toEqual(['stable', 'beta', 'dev']);
  });

  it('is the set that applies, unchanged, with no extras (#1099)', () => {
    expect(channelsFor({ releaseChannels: [Beta] }, ['stable'])).toEqual(['beta']);
    expect(channelsFor(null, ['stable', 'beta'])).toEqual(['stable', 'beta']);
  });
});

describe('stored channel sets (#1099)', () => {
  it('stores a set stable first, each channel once (#1099)', () => {
    expect(inStoredOrder([Dev, Stable, Dev])).toEqual([Stable, Dev]);
    expect(inStoredOrder([])).toEqual([]);
  });

  it('compares sets whatever their order (#1099)', () => {
    expect(sameChannels([Stable, Beta], [Beta, Stable])).toBe(true);
    expect(sameChannels([Stable], [Stable, Beta])).toBe(false);
    expect(sameChannels([Stable], [Beta])).toBe(false);
  });
});
