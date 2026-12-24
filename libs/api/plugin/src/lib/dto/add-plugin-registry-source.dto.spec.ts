import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AddPluginRegistrySourceDto, PLUGIN_REGISTRY_INDEX_URL_MAX_LENGTH } from './add-plugin-registry-source.dto';

describe('AddPluginRegistrySourceDto (#1101)', () => {
  // Mirrors the global pipe (apps/api/src/main.ts), which converts implicitly.
  const invalidProperties = async (plain: Record<string, unknown>): Promise<string[]> =>
    (await validate(plainToInstance(AddPluginRegistrySourceDto, plain, { enableImplicitConversion: true }))).map(
      (error) => error.property,
    );

  it.each([
    'https://registry.example.test/registry/index.json',
    'http://127.0.0.1:4321/registry/index.json',
    'http://registry:8080/index.json',
    'http://my_registry.internal/index.json',
    // A username or password is the service's to refuse, with its own code.
    'https://user:token@registry.example.test/index.json',
  ])('accepts %s', async (indexUrl) => {
    await expect(invalidProperties({ indexUrl })).resolves.toEqual([]);
  });

  it.each([
    undefined,
    null,
    '',
    'registry.example.test/index.json',
    'ftp://registry.example.test/index.json',
    'file:///etc/passwd',
    // Postgres refuses a NUL byte in text.
    'https://registry.example.test/index\u0000.json',
    5,
    ['https://registry.example.test/index.json'],
  ])('refuses %j', async (indexUrl) => {
    await expect(invalidProperties({ indexUrl })).resolves.toEqual(['indexUrl']);
  });

  it('takes an address of at most 2048 characters', async () => {
    const base = 'https://registry.example.test/';
    const longest = base + 'a'.repeat(PLUGIN_REGISTRY_INDEX_URL_MAX_LENGTH - base.length);

    await expect(invalidProperties({ indexUrl: longest })).resolves.toEqual([]);
    await expect(invalidProperties({ indexUrl: `${longest}a` })).resolves.toEqual(['indexUrl']);
  });
});
