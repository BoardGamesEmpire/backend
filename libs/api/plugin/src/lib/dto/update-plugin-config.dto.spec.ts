import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdatePluginConfigDto } from './update-plugin-config.dto';

// Mirrors the global pipe (apps/api/src/main.ts), which converts implicitly.
const transformed = (plain: Record<string, unknown>): UpdatePluginConfigDto =>
  plainToInstance(UpdatePluginConfigDto, plain, { enableImplicitConversion: true });

const failedConstraints = async (plain: Record<string, unknown>): Promise<Record<string, string[]>> =>
  Object.fromEntries(
    (await validate(transformed(plain))).map((error) => [error.property, Object.keys(error.constraints ?? {})]),
  );

describe('the settings write body (#581)', () => {
  it('refuses a body with neither config nor secrets with the one message that says so', async () => {
    // Not a second "must be an object" beside it: absence is configOrSecretsSent's to judge.
    await expect(failedConstraints({})).resolves.toEqual({ secrets: ['configOrSecretsSent'] });
  });

  it('takes config alone, secrets alone, or both', async () => {
    await expect(failedConstraints({ config: { webhookUrl: 'https://hook.test' } })).resolves.toEqual({});
    await expect(failedConstraints({ secrets: { apiKey: 'k-1' } })).resolves.toEqual({});
    await expect(failedConstraints({ config: {}, secrets: { apiKey: null } })).resolves.toEqual({});
  });

  it('refuses a config or a secrets map that is not an object, null included', async () => {
    await expect(failedConstraints({ config: null })).resolves.toEqual({ config: ['isObject'] });
    await expect(failedConstraints({ secrets: null })).resolves.toEqual({ secrets: ['isObject'] });
    await expect(failedConstraints({ secrets: 'k-1' })).resolves.toEqual({ secrets: ['isObject'] });
  });

  it("leaves each secret's value to the service: a number passes validation unconverted, for the service to refuse", async () => {
    const sent = { apiKey: 5, token: null, webhookUrl: 'https://hook.test' };
    const dto = transformed({ secrets: sent });

    await expect(validate(dto)).resolves.toEqual([]);
    // Implicit conversion leaves a Record's values as sent, so the service
    // sees the number and refuses it as secret-not-string rather than storing
    // '5' (#581).
    expect(dto.secrets).toEqual(sent);
  });
});
