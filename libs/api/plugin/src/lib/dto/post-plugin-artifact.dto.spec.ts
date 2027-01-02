import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH,
  PLUGIN_REGISTRY_ENTRY_INPUT_MAX_LENGTH,
  PLUGIN_REGISTRY_ENTRY_VERSION_MAX_LENGTH,
  PostPluginArtifactDto,
} from './post-plugin-artifact.dto';

const SHA = 'a'.repeat(64);
const ENTRY = { registrySlug: 'bge-official', slug: 'acme.demo-sink', version: '1.2.0' };

describe('PostPluginArtifactDto', () => {
  // Mirrors the global pipe (apps/api/src/main.ts), which converts implicitly.
  const toDto = (plain: Record<string, unknown>): PostPluginArtifactDto =>
    plainToInstance(PostPluginArtifactDto, plain, { enableImplicitConversion: true });

  const invalidProperties = async (plain: Record<string, unknown>): Promise<string[]> =>
    (await validate(toDto(plain))).map((error) => error.property);

  it('a link still needs sha256 (#1097)', async () => {
    await expect(invalidProperties({ url: 'https://example.test/acme.demo-sink.tgz' })).resolves.toEqual(['sha256']);
    await expect(invalidProperties({ url: 'https://example.test/acme.demo-sink.tgz', sha256: SHA })).resolves.toEqual(
      [],
    );
  });

  // The multipart half: a file arrives beside the body, which then holds only the checksum.
  it('an upload still needs sha256 (#1094)', async () => {
    await expect(invalidProperties({})).resolves.toEqual(['sha256']);
    await expect(invalidProperties({ sha256: '' })).resolves.toEqual(['sha256']);
  });

  // The server takes the checksum from the entry, so the client need not copy it (#1097).
  it('a registry entry needs no sha256 (#1097)', async () => {
    await expect(invalidProperties({ registry: ENTRY })).resolves.toEqual([]);
  });

  it('a registry entry may carry a sha256 to cross-check (#1097)', async () => {
    await expect(invalidProperties({ registry: ENTRY, sha256: SHA })).resolves.toEqual([]);
  });

  // The receiver quotes a value that is not a checksum back in its refusal,
  // so the cap holds beside an entry too (#1097).
  it('caps a sha256 sent beside a registry entry (#1097)', async () => {
    await expect(
      invalidProperties({ registry: ENTRY, sha256: 'a'.repeat(PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH + 1) }),
    ).resolves.toEqual(['sha256']);
    await expect(invalidProperties({ registry: ENTRY, sha256: '' })).resolves.toEqual(['sha256']);
  });

  it('a null registry is no entry, so sha256 is needed (#1097)', async () => {
    await expect(invalidProperties({ registry: null })).resolves.toEqual(['sha256']);
  });

  it.each(['registrySlug', 'slug', 'version'] as const)(
    'refuses a registry entry with no %s (#1097)',
    async (field) => {
      const errors = await validate(toDto({ registry: { ...ENTRY, [field]: undefined } }));

      expect(errors.map((error) => error.property)).toEqual(['registry']);
      expect(errors[0]?.children?.map((child) => child.property)).toEqual([field]);
    },
  );

  // The catalog quotes each of them back in its refusals (#1097).
  it.each(['registrySlug', 'slug'] as const)('caps the registry entry %s (#1097)', async (field) => {
    await expect(
      invalidProperties({
        registry: { ...ENTRY, [field]: 'a'.repeat(PLUGIN_REGISTRY_ENTRY_INPUT_MAX_LENGTH + 1) },
      }),
    ).resolves.toEqual(['registry']);
    await expect(
      invalidProperties({ registry: { ...ENTRY, [field]: 'a'.repeat(PLUGIN_REGISTRY_ENTRY_INPUT_MAX_LENGTH) } }),
    ).resolves.toEqual([]);
  });

  // Semver accepts canonical versions up to 256 characters, so a 129-character
  // prerelease the registry offers must pass validation (#1097).
  it('allows canonical semver versions up to 256 characters and caps beyond it (#1097)', async () => {
    await expect(invalidProperties({ registry: { ...ENTRY, version: `1.2.3-${'a'.repeat(123)}` } })).resolves.toEqual(
      [],
    );
    await expect(
      invalidProperties({ registry: { ...ENTRY, version: 'a'.repeat(PLUGIN_REGISTRY_ENTRY_VERSION_MAX_LENGTH) } }),
    ).resolves.toEqual([]);
    await expect(
      invalidProperties({ registry: { ...ENTRY, version: 'a'.repeat(PLUGIN_REGISTRY_ENTRY_VERSION_MAX_LENGTH + 1) } }),
    ).resolves.toEqual(['registry']);
  });

  describe('the release channel of a registry entry (#1101)', () => {
    it.each(['Stable', 'Beta', 'Dev'])('accepts %s', async (channel) => {
      await expect(invalidProperties({ registry: { ...ENTRY, channel } })).resolves.toEqual([]);
    });

    // A null is not an omitted channel: it would reach the server as one named.
    it.each(['beta', 'Nightly', '', null, 2])('refuses %j', async (channel) => {
      const errors = await validate(toDto({ registry: { ...ENTRY, channel } }));

      expect(errors.map((error) => error.property)).toEqual(['registry']);
      expect(errors[0]?.children?.map((child) => child.property)).toEqual(['channel']);
    });
  });

  it('refuses a registry entry that is not an object (#1097)', async () => {
    await expect(invalidProperties({ registry: 'bge-official/acme.demo-sink@1.2.0' })).resolves.toEqual(['registry']);
  });

  // @ValidateNested checks an array's elements and passes the array itself, so
  // without the object check an array reached the receiver as an entry with no
  // slugs and Prisma answered 500 (#1097).
  it.each([[[]], [[ENTRY]]])('refuses an array as the registry entry (#1097): %j', async (registry) => {
    await expect(invalidProperties({ registry })).resolves.toEqual(['registry']);
  });
});
