import { PluginExecutionMode } from '@bge/database';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SetPluginExecutionModeDto } from './set-plugin-execution-mode.dto';

describe('SetPluginExecutionModeDto (#197)', () => {
  // Mirrors the global pipe (apps/api/src/main.ts).
  const toDto = (plain: Record<string, unknown>): SetPluginExecutionModeDto =>
    plainToInstance(SetPluginExecutionModeDto, plain, { enableImplicitConversion: true });

  it.each(Object.values(PluginExecutionMode))('accepts %s (#197)', async (mode) => {
    await expect(validate(toDto({ mode }))).resolves.toHaveLength(0);
  });

  it('accepts null, which clears the override (#579)', async () => {
    await expect(validate(toDto({ mode: null }))).resolves.toHaveLength(0);
  });

  it.each([
    ['a body without a mode', {}],
    ['a mode that is not one', { mode: 'Worker' }],
    ["the manifest's spelling", { mode: 'separate-process' }],
  ])('refuses %s (#197)', async (_, plain) => {
    const errors = await validate(toDto(plain));

    expect(errors.map((error) => error.property)).toEqual(['mode']);
  });
});
