import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactNameFor, FALLBACK_ARTIFACT_NAME, isArtifactNameTooLong, readArtifactName } from './artifact-name.js';

const manifest = (fields: Record<string, unknown>): string => JSON.stringify({ name: { en: 'Demo' }, ...fields });

describe('artifactNameFor (#1093)', () => {
  it('names the plugin artifact <slug>-<version>', () => {
    expect(artifactNameFor(manifest({ slug: 'acme.demo-sink', version: '1.2.0' }))).toBe('acme.demo-sink-1.2.0');
  });

  it.each(['v1.2.0', '1.2.0+build.7'])(
    'falls back to package for %p, which the validator refuses as not canonical, so it is reported once (#318)',
    (version) => {
      expect(artifactNameFor(manifest({ slug: 'acme.demo-sink', version }))).toBe(FALLBACK_ARTIFACT_NAME);
    },
  );

  it.each<[string, string]>([
    ['a slug the server refuses', manifest({ slug: '../evil', version: '1.2.0' })],
    ['a version semver cannot read', manifest({ slug: 'acme.demo-sink', version: '../../up' })],
    ['a slug that is not a string', manifest({ slug: 7, version: '1.2.0' })],
    ['no version', manifest({ slug: 'acme.demo-sink' })],
    ['a plugin manifest that is not an object', '[]'],
    ['a plugin manifest that is not JSON', '{ "slug": '],
  ])('falls back to package for %s, leaving the validator to report it', (_name, text) => {
    expect(artifactNameFor(text)).toBe(FALLBACK_ARTIFACT_NAME);
    expect(FALLBACK_ARTIFACT_NAME).toBe('package');
  });
});

describe('isArtifactNameTooLong (#1093)', () => {
  // `.tgz.sha256` adds 11 bytes, so 244 is the longest name whose checksum file fits in 255.
  it('accepts a name whose checksum file name is exactly 255 bytes', () => {
    expect(isArtifactNameTooLong('a'.repeat(244))).toBe(false);
  });

  it('refuses a name one byte longer', () => {
    expect(isArtifactNameTooLong('a'.repeat(245))).toBe(true);
  });

  it('refuses the longest slug with a long version, which the plugin manifest validator accepts', () => {
    expect(
      isArtifactNameTooLong(
        artifactNameFor(manifest({ slug: `${'a'.repeat(39)}.${'b'.repeat(64)}`, version: `1.2.0-${'c'.repeat(200)}` })),
      ),
    ).toBe(true);
  });
});

describe('readArtifactName (#1093)', () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bge-artifact-name-spec-'));
  });

  afterAll(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it("reads the name from the folder's manifest.json", async () => {
    const dir = await mkdtemp(join(root, 'plugin-'));
    await writeFile(join(dir, 'manifest.json'), manifest({ slug: 'acme.demo-sink', version: '1.2.0' }));

    await expect(readArtifactName(dir)).resolves.toBe('acme.demo-sink-1.2.0');
  });

  it('falls back to package when the folder has no manifest.json', async () => {
    await expect(readArtifactName(await mkdtemp(join(root, 'empty-')))).resolves.toBe(FALLBACK_ARTIFACT_NAME);
  });
});
