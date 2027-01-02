import { parseRegistryIndex } from './registry-index.js';
import { RELEASE_NOTES_MAX_LENGTH, SECURITY_ADVISORY_MAX_LENGTH } from './release.js';

const SHA = 'a'.repeat(64);

const rawRelease = (extra: Record<string, unknown> = {}) => ({
  version: '1.2.0',
  tarballUrl: 'https://example.test/1.2.0.tgz',
  sha256: SHA,
  ...extra,
});

const parsedEntry = (releases: Record<string, unknown>) => {
  const result = parseRegistryIndex({
    registrySchemaVersion: 1,
    slug: 'bge-official',
    name: 'Registry',
    plugins: [
      {
        slug: 'acme.paperless-integration',
        displayName: 'Paperless',
        description: 'Paperless',
        author: { name: 'An Author' },
        category: 'media-integration',
        releases,
      },
    ],
  });

  if (result.kind !== 'parsed') {
    throw new Error(`expected a parsed index, got ${result.kind}`);
  }

  return { releases: result.index.entries[0]?.releases ?? {}, skipped: result.skipped };
};

const stable = (extra: Record<string, unknown> = {}) => parsedEntry({ stable: rawRelease(extra) }).releases.stable;

describe('a registry release (#1099)', () => {
  it('keeps the security advisory, the BGE range and the release notes (#1099)', () => {
    const fields = { securityAdvisory: 'Update now.', bgeCompat: '>=0.1.0 <1.0.0', releaseNotes: '- Fixed a race.' };

    expect(stable(fields)).toEqual(rawRelease(fields));
  });

  it('parses as before without the new fields, and reads null in any of them as absent (#1099)', () => {
    expect(stable()).toEqual(rawRelease());
    expect(stable({ securityAdvisory: null, bgeCompat: null, releaseNotes: null })).toEqual(rawRelease());
  });

  it('skips a release whose BGE range is not a range and keeps the other releases (#1099)', () => {
    const { releases, skipped } = parsedEntry({
      stable: rawRelease({ bgeCompat: 'not-a-range' }),
      beta: rawRelease({ version: '1.3.0-beta.1', bgeCompat: '>=0.1.0' }),
    });

    expect(Object.keys(releases)).toEqual(['beta']);
    expect(skipped).toEqual([
      { kind: 'release', slug: 'acme.paperless-integration', channel: 'stable', reason: 'malformed' },
    ]);
  });

  it.each(['securityAdvisory', 'releaseNotes', 'bgeCompat'])(
    'skips a release whose %s is not text (#1099)',
    (field) => {
      expect(stable({ [field]: 42 })).toBeUndefined();
    },
  );

  it('takes NUL and other control characters out of the text, keeping newlines and tabs (#1099)', () => {
    const dirty = 'a\u0000b\u0007c\r\nd\te\u007f\u009bf\ud800g';

    expect(stable({ securityAdvisory: dirty, releaseNotes: dirty })).toMatchObject({
      securityAdvisory: 'abc\nd\tefg',
      releaseNotes: 'abc\nd\tefg',
    });
  });

  it('reads blank text as absent (#1099)', () => {
    const release = stable({ securityAdvisory: ' \n\t ', releaseNotes: '\u0000', bgeCompat: '  ' });

    expect(release).toEqual(rawRelease());
  });

  it.each([
    ['securityAdvisory', SECURITY_ADVISORY_MAX_LENGTH],
    ['releaseNotes', RELEASE_NOTES_MAX_LENGTH],
  ])('cuts a long %s instead of refusing the release (#1099)', (field, maxLength) => {
    expect(stable({ [field]: 'x'.repeat(maxLength + 1) })).toHaveProperty(field, 'x'.repeat(maxLength));
    expect(stable({ [field]: 'x'.repeat(maxLength) })).toHaveProperty(field, 'x'.repeat(maxLength));
  });

  it('trims before it measures and cuts, so padding cannot push an advisory off the end (#1099)', () => {
    const padded = `\n\n${' '.repeat(SECURITY_ADVISORY_MAX_LENGTH)}CRITICAL: update\n  `;

    expect(stable({ securityAdvisory: padded })?.securityAdvisory).toBe('CRITICAL: update');
  });

  it('leaves no whitespace at the end of text it cuts (#1099)', () => {
    const text = `a${' '.repeat(SECURITY_ADVISORY_MAX_LENGTH)}b`;

    expect(stable({ securityAdvisory: text })?.securityAdvisory).toBe('a');
  });

  // A bare carriage return is a line break too: deleting it would join a heading to its text.
  it('reads a carriage return, alone or before a newline, as one newline (#1099)', () => {
    const text = '# Head\rline2\r\nline3';

    expect(stable({ releaseNotes: text, securityAdvisory: text })).toMatchObject({
      releaseNotes: '# Head\nline2\nline3',
      securityAdvisory: '# Head\nline2\nline3',
    });
  });

  it('drops the whole of an emoji that the cut would split (#1099)', () => {
    const text = `${'x'.repeat(SECURITY_ADVISORY_MAX_LENGTH - 1)}\u{1F3B2}`;

    expect(stable({ securityAdvisory: text })?.securityAdvisory).toBe('x'.repeat(SECURITY_ADVISORY_MAX_LENGTH - 1));
  });

  it('holds the lengths the plan sets (#1099)', () => {
    expect([RELEASE_NOTES_MAX_LENGTH, SECURITY_ADVISORY_MAX_LENGTH]).toEqual([10_000, 2_000]);
  });

  it('skips a release whose link holds a control character, which a database cannot store (#1099)', () => {
    expect(stable({ tarballUrl: 'https://example.test/a\u0000.tgz' })).toBeUndefined();
  });

  it('reads a BGE range without the whitespace around it (#1099)', () => {
    expect(stable({ bgeCompat: ' >=0.1.0 \n' })?.bgeCompat).toBe('>=0.1.0');
  });

  // The server refuses to download such a link, so the release could never be installed.
  it.each([
    'https://user:token@example.test/a.tgz',
    'https://token@example.test/a.tgz',
    'https://:pw@example.test/a.tgz',
  ])('skips a release whose link carries credentials, %s (#1099)', (tarballUrl) => {
    const { releases, skipped } = parsedEntry({
      stable: rawRelease({ tarballUrl }),
      beta: rawRelease({ version: '1.3.0-beta.1' }),
    });

    expect(Object.keys(releases)).toEqual(['beta']);
    expect(skipped).toEqual([
      { kind: 'release', slug: 'acme.paperless-integration', channel: 'stable', reason: 'malformed' },
    ]);
  });
});
