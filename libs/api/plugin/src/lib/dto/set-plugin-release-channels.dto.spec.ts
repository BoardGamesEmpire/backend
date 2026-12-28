import { PluginReleaseChannel } from '@bge/database';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SetPluginReleaseChannelsDto } from './set-plugin-release-channels.dto';

describe('SetPluginReleaseChannelsDto (#1099)', () => {
  // Mirrors the global pipe (apps/api/src/main.ts).
  const toDto = (plain: Record<string, unknown>): SetPluginReleaseChannelsDto =>
    plainToInstance(SetPluginReleaseChannelsDto, plain, { enableImplicitConversion: true });

  it.each([[[]], [['Beta']], [Object.values(PluginReleaseChannel)]])(
    'accepts %j (#1099)',
    async (extraReleaseChannels) => {
      await expect(validate(toDto({ extraReleaseChannels }))).resolves.toHaveLength(0);
    },
  );

  it.each([
    ['null', { extraReleaseChannels: null }],
    ['a body without the field', {}],
    ['a channel named twice', { extraReleaseChannels: ['Beta', 'Beta'] }],
    ["the manifest's spelling", { extraReleaseChannels: ['beta'] }],
    ['a channel that is not one', { extraReleaseChannels: ['Nightly'] }],
    // Implicit conversion would wrap a lone string in a list (#1418).
    ['a channel on its own, not in a list', { extraReleaseChannels: 'Beta' }],
  ])('refuses %s (#1099)', async (_name, plain) => {
    const errors = await validate(toDto(plain));

    expect(errors.map((error) => error.property)).toEqual(['extraReleaseChannels']);
  });
});
