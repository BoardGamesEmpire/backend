'use strict';
const { notesStart } = require('./rules');

const release = (tag_name, draft = false) => ({ tag_name, draft });

describe('notesStart (#601)', () => {
  it('starts at the newest earlier version that has a Release, by version and not by listing order', () => {
    const releases = [release('v0.9.0'), release('v0.10.0'), release('v0.2.0')];

    expect(notesStart({ tag: 'v0.11.0', releases })).toBe('v0.10.0');
  });

  it("skips a version whose Release was never made, so this release lists that one's changes too", () => {
    // v0.3.0 was tagged, but its CI failed before its Release was made.
    expect(notesStart({ tag: 'v0.4.0', releases: [release('v0.2.0'), release('v0.1.0')] })).toBe('v0.2.0');
  });

  it("never starts at a plugin's release, a release candidate or a draft", () => {
    const releases = [
      release('plugin-boardgamegeek-v1.0.0'),
      release('v0.3.0-rc.1'),
      release('v0.3.0', true),
      release('v0.2.0'),
    ];

    expect(notesStart({ tag: 'v0.4.0', releases })).toBe('v0.2.0');
  });

  it('ignores newer releases, as on a re-run of an older one', () => {
    expect(notesStart({ tag: 'v0.3.0', releases: [release('v0.4.0'), release('v0.2.0')] })).toBe('v0.2.0');
  });

  it('has no start for v0.1.0, the first release', () => {
    expect(notesStart({ tag: 'v0.1.0', releases: [release('plugin-igdb-v0.1.0')] })).toBeNull();
  });

  it('refuses any other version with no earlier Release, since GitHub would then pick a start of its own', () => {
    expect(() => notesStart({ tag: 'v0.2.0', releases: [release('plugin-igdb-v0.1.0')] })).toThrow(
      'no version before v0.2.0 has a GitHub Release',
    );
  });
});
