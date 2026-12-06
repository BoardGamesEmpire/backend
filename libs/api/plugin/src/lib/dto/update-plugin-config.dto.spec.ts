import { BadRequestException, ValidationPipe } from '@nestjs/common';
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

describe('the settings write body keeps the document exactly as sent (#581)', () => {
  // The global pipe's own options (apps/api/src/main.ts), run end to end: its
  // class-transformer pass drops a key named after an `Object.prototype`
  // method, so a stored document could differ from the one sent. Nest's own
  // pipe also deletes `constructor`, `prototype` and `__proto__` keys from the
  // body before this DTO sees it, which nothing on the DTO can undo.
  const pipe = new ValidationPipe({
    forbidNonWhitelisted: true,
    transform: true,
    whitelist: true,
    transformOptions: { enableImplicitConversion: true },
  });

  const throughPipe = (json: string): Promise<UpdatePluginConfigDto> =>
    pipe.transform(JSON.parse(json), { type: 'body', metatype: UpdatePluginConfigDto });

  it('keeps every key of config, nested ones included, even one named after an Object.prototype method', async () => {
    const dto = await throughPipe(
      '{"config":{"toString":1,"a":{"valueOf":2,"isPrototypeOf":{"hasOwnProperty":3}},"list":[{"toLocaleString":4}]}}',
    );

    expect(dto.config).toEqual({
      toString: 1,
      a: { valueOf: 2, isPrototypeOf: { hasOwnProperty: 3 } },
      list: [{ toLocaleString: 4 }],
    });
  });

  it('keeps a secrets key named after an Object.prototype method, so the service can refuse it as undeclared', async () => {
    const dto = await throughPipe('{"secrets":{"toString":"x","valueOf":null}}');

    expect(dto.secrets).toEqual({ toString: 'x', valueOf: null });
  });

  it('hands the service the very object the body parsed to, not a copy, so no key is assigned anywhere', async () => {
    const body = JSON.parse('{"config":{"a":{"b":1}},"secrets":{"apiKey":"k"}}');

    const dto = await pipe.transform(body, { type: 'body', metatype: UpdatePluginConfigDto });

    expect(dto.config).toBe(body.config);
    expect(dto.secrets).toBe(body.secrets);
  });

  it('still refuses a body with neither, and a config or secrets map that is not an object, naming the property', async () => {
    // The pipe's refusal as the failing properties, not just any throw.
    class Refused extends BadRequestException {
      constructor(readonly properties: string[]) {
        super();
      }
    }

    const refusedProperties = async (json: string): Promise<string[]> => {
      const refusing = new ValidationPipe({
        forbidNonWhitelisted: true,
        transform: true,
        whitelist: true,
        transformOptions: { enableImplicitConversion: true },
        exceptionFactory: (errors) => new Refused(errors.map((error) => error.property)),
      });
      const refused = await refusing
        .transform(JSON.parse(json), { type: 'body', metatype: UpdatePluginConfigDto })
        .then(() => undefined)
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused).toBeInstanceOf(Refused);

      return refused instanceof Refused ? refused.properties : [];
    };

    await expect(refusedProperties('{}')).resolves.toEqual(['secrets']);
    await expect(refusedProperties('{"config":null}')).resolves.toEqual(['config']);
    await expect(refusedProperties('{"secrets":"k-1"}')).resolves.toEqual(['secrets']);
  });
});
