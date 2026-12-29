import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SetPluginUpdateCheckDto } from './set-plugin-update-check.dto';

describe('SetPluginUpdateCheckDto (#1099)', () => {
  // Mirrors the global pipe (apps/api/src/main.ts).
  const toDto = (plain: Record<string, unknown>): SetPluginUpdateCheckDto =>
    plainToInstance(SetPluginUpdateCheckDto, plain, { enableImplicitConversion: true });

  it.each([true, false])('accepts %s (#1099)', async (enabled) => {
    const dto = toDto({ enabled });

    await expect(validate(dto)).resolves.toHaveLength(0);
    expect(dto.enabled).toBe(enabled);
  });

  it.each([
    ['null', { enabled: null }],
    ['a body without the field', {}],
    // Implicit conversion would read any text, "false" included, as true.
    ['the word "false"', { enabled: 'false' }],
    ['a number', { enabled: 0 }],
  ])('refuses %s (#1099)', async (_name, plain) => {
    const errors = await validate(toDto(plain));

    expect(errors.map((error) => error.property)).toEqual(['enabled']);
  });
});
