import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdatePluginRegistrySourceDto } from './update-plugin-registry-source.dto';

describe('UpdatePluginRegistrySourceDto (#1101)', () => {
  // Mirrors the global pipe (apps/api/src/main.ts), which converts implicitly.
  const toDto = (plain: Record<string, unknown>): UpdatePluginRegistrySourceDto =>
    plainToInstance(UpdatePluginRegistrySourceDto, plain, { enableImplicitConversion: true });

  const invalidProperties = async (plain: Record<string, unknown>): Promise<string[]> =>
    (await validate(toDto(plain))).map((error) => error.property);

  it('lets each field be left out', async () => {
    await expect(invalidProperties({})).resolves.toEqual([]);
    expect(toDto({}).enabled).toBeUndefined();
    expect(toDto({}).releaseChannels).toBeUndefined();
  });

  it.each([true, false])('keeps enabled %s as sent', async (enabled) => {
    await expect(invalidProperties({ enabled })).resolves.toEqual([]);
    expect(toDto({ enabled }).enabled).toBe(enabled);
  });

  // Implicit conversion would turn "false" into true, and switch a source on.
  it.each([null, 'false', 'true', 0, {}])('refuses enabled %j', async (enabled) => {
    await expect(invalidProperties({ enabled })).resolves.toEqual(['enabled']);
  });

  it('takes null as following the server, and keeps it null', async () => {
    await expect(invalidProperties({ releaseChannels: null })).resolves.toEqual([]);
    expect(toDto({ releaseChannels: null }).releaseChannels).toBeNull();
  });

  it('takes a set of release channels', async () => {
    await expect(invalidProperties({ releaseChannels: ['Beta'] })).resolves.toEqual([]);
    await expect(invalidProperties({ releaseChannels: ['Stable', 'Beta', 'Dev'] })).resolves.toEqual([]);
  });

  it.each([[[]], [['Beta', 'Beta']], [['beta']], [['Nightly']], [[null]], ['Beta'], [{}]])(
    'refuses releaseChannels %j',
    async (releaseChannels) => {
      await expect(invalidProperties({ releaseChannels })).resolves.toEqual(['releaseChannels']);
    },
  );
});
