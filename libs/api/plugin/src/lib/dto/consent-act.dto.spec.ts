import { PluginGrantStatus, RiskLevel } from '@bge/database';
import { ValidationPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CONSENT_ACT_MAX_ANSWERS,
  ReviewConsentDto,
  SwitchOnHouseholdPluginDto,
  SwitchOnUserPluginDto,
  ToggleConsentDto,
} from './consent-act.dto';

const SHA = 'a'.repeat(64);
const ANSWER = { permissionSlug: 'plugin|sample|sync', status: PluginGrantStatus.Granted, riskLevel: RiskLevel.Low };

// Mirrors the global pipe (apps/api/src/main.ts), which converts implicitly.
const invalidProperties = async <T extends object>(
  Dto: new () => T,
  plain: Record<string, unknown>,
): Promise<string[]> =>
  (await validate(plainToInstance(Dto, plain, { enableImplicitConversion: true }))).map((error) => error.property);

describe('consent act bodies (#1150)', () => {
  it.each(['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)])(
    'refuses a sha that is not 64 lowercase hex characters: %s',
    async (manifestSha256) => {
      await expect(invalidProperties(ReviewConsentDto, { manifestSha256, answers: [ANSWER] })).resolves.toEqual([
        'manifestSha256',
      ]);
    },
  );

  it('refuses an answer without a risk level', async () => {
    const withoutRisk = { permissionSlug: ANSWER.permissionSlug, status: ANSWER.status };

    await expect(invalidProperties(ToggleConsentDto, { manifestSha256: SHA, answer: withoutRisk })).resolves.toEqual([
      'answer',
    ]);
    await expect(invalidProperties(ReviewConsentDto, { manifestSha256: SHA, answers: [withoutRisk] })).resolves.toEqual(
      ['answers'],
    );
  });

  it('refuses an answer status other than Granted or Denied', async () => {
    await expect(
      invalidProperties(ToggleConsentDto, { manifestSha256: SHA, answer: { ...ANSWER, status: 'Pending' } }),
    ).resolves.toEqual(['answer']);
  });

  it('a household switch-on accepts an empty answers list', async () => {
    await expect(invalidProperties(SwitchOnHouseholdPluginDto, { manifestSha256: SHA, answers: [] })).resolves.toEqual(
      [],
    );
  });

  it('a switch-on requires the answers property itself', async () => {
    await expect(invalidProperties(SwitchOnUserPluginDto, { manifestSha256: SHA })).resolves.toEqual(['answers']);
  });

  // A user's switch-on carries their own settings as a household's does (#228).
  const SWITCH_ON_BODIES = [
    ['household', SwitchOnHouseholdPluginDto],
    ['user', SwitchOnUserPluginDto],
  ] as const;

  // Each switch-on describes its own unit's part in Swagger, though both share
  // the decorators (#228).
  it.each([
    ['household', SwitchOnHouseholdPluginDto, 'config.household', 'Household plugin secrets'],
    ['user', SwitchOnUserPluginDto, 'config.user', 'Your plugin secrets'],
  ] as const)('a %s switch-on describes its own settings part in Swagger (#228)', (_unit, Dto, part, secrets) => {
    const described = (property: string): { description: string; required: boolean } =>
      Reflect.getMetadata('swagger/apiModelProperties', Dto.prototype, property);

    expect(described('config')).toEqual(expect.objectContaining({ required: false }));
    expect(described('config').description).toContain(part);
    expect(described('secrets').description.startsWith(secrets)).toBe(true);
  });

  it.each(SWITCH_ON_BODIES)(
    'a %s switch-on refuses a config that is not an object (#581, #228)',
    async (_unit, Dto) => {
      await expect(invalidProperties(Dto, { manifestSha256: SHA, answers: [], config: null })).resolves.toEqual([
        'config',
      ]);
    },
  );

  it.each(SWITCH_ON_BODIES)(
    'a %s switch-on refuses a secrets map that is not an object (#581, #228)',
    async (_unit, Dto) => {
      await expect(invalidProperties(Dto, { manifestSha256: SHA, answers: [], secrets: null })).resolves.toEqual([
        'secrets',
      ]);
    },
  );

  it.each(SWITCH_ON_BODIES)(
    "a %s switch-on leaves each secret's value to the service: a number passes validation unconverted, for the service to refuse (#581, #228)",
    async (_unit, Dto) => {
      const secrets = { apiKey: 5, token: null };
      const dto = plainToInstance(
        Dto,
        { manifestSha256: SHA, answers: [], secrets },
        { enableImplicitConversion: true },
      );

      await expect(validate(dto)).resolves.toEqual([]);
      expect(dto.secrets).toEqual(secrets);
    },
  );

  describe.each(SWITCH_ON_BODIES)(
    'a %s switch-on keeps config and secrets exactly as sent (#581, #228)',
    (_unit, Dto) => {
      // The global pipe's own options (apps/api/src/main.ts), run end to end: its
      // class-transformer pass drops a key named after an `Object.prototype`
      // method, so a stored document could differ from the one sent. Nest's own
      // pipe also deletes `constructor`, `prototype` and `__proto__` keys from
      // the body before this DTO sees it, which nothing on the DTO can undo.
      const pipe = new ValidationPipe({
        forbidNonWhitelisted: true,
        transform: true,
        whitelist: true,
        transformOptions: { enableImplicitConversion: true },
      });

      const throughPipe = (extra: string): Promise<SwitchOnHouseholdPluginDto | SwitchOnUserPluginDto> =>
        pipe.transform(JSON.parse(`{"manifestSha256":"${SHA}","answers":[],${extra}}`), {
          type: 'body',
          metatype: Dto,
        });

      it('keeps a config key, nested ones included, named after an Object.prototype method', async () => {
        const dto = await throughPipe('"config":{"toString":1,"a":{"valueOf":2}}');

        expect(dto.config).toEqual({ toString: 1, a: { valueOf: 2 } });
      });

      it('keeps a secrets key named after an Object.prototype method, so the service can refuse it as undeclared', async () => {
        const dto = await throughPipe('"secrets":{"hasOwnProperty":"x"}');

        expect(dto.secrets).toEqual({ hasOwnProperty: 'x' });
      });
    },
  );

  it('a review refuses an empty answers list', async () => {
    await expect(invalidProperties(ReviewConsentDto, { manifestSha256: SHA, answers: [] })).resolves.toEqual([
      'answers',
    ]);
  });

  it('refuses more answers than a manifest can request', async () => {
    const answers = Array.from({ length: CONSENT_ACT_MAX_ANSWERS + 1 }, (_, i) => ({
      ...ANSWER,
      permissionSlug: `plugin|sample|p${i}`,
    }));

    await expect(invalidProperties(SwitchOnUserPluginDto, { manifestSha256: SHA, answers })).resolves.toEqual([
      'answers',
    ]);
  });

  it('accepts a toggle with one answer', async () => {
    await expect(invalidProperties(ToggleConsentDto, { manifestSha256: SHA, answer: ANSWER })).resolves.toEqual([]);
  });

  // Whether the server supports the locale is the controller's call, answered
  // with its own stable code; the body checks only its shape (#1301).
  it('every act body takes an optional locale, a string of at most 35 characters (#1301)', async () => {
    const bodies: readonly (readonly [new () => object, Record<string, unknown>])[] = [
      [SwitchOnHouseholdPluginDto, { manifestSha256: SHA, answers: [] }],
      [SwitchOnUserPluginDto, { manifestSha256: SHA, answers: [] }],
      [ToggleConsentDto, { manifestSha256: SHA, answer: ANSWER }],
      [ReviewConsentDto, { manifestSha256: SHA, answers: [ANSWER] }],
    ];

    for (const [Dto, body] of bodies) {
      await expect(invalidProperties(Dto, body)).resolves.toEqual([]);
      await expect(invalidProperties(Dto, { ...body, locale: 'de' })).resolves.toEqual([]);
      await expect(invalidProperties(Dto, { ...body, locale: 'x'.repeat(36) })).resolves.toEqual(['locale']);
    }
  });
});
