import { validationCatalogKeys } from '@bge/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  LIVE_DATE_AUTO_END_HOURS,
  PASSWORD_RESET_LINK_LIFETIME_MINUTES,
  SELF_CHECK_IN_HOURS_BEFORE_START,
  UpdateSystemSettingsDto,
} from './update-system-settings.dto';

type PlainPayload = Record<string, unknown>;

/** Mirrors the global I18nValidationPipe configuration (see apps/api main.ts). */
async function validateAsThePipeDoes(payload: PlainPayload) {
  const dto = plainToInstance(UpdateSystemSettingsDto, payload, { enableImplicitConversion: true });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });

  return { dto, errors };
}

const keysFor = async (payload: PlainPayload) => validationCatalogKeys((await validateAsThePipeDoes(payload)).errors);

const NOT_NULLABLE = [
  'name',
  'allowPasswordResets',
  'allowUserRegistration',
  'allowEmailRegistration',
  'allowUsernameChange',
  'feedbackReportRetentionDays',
  'feedbackReportServerRedactionEnabled',
  'requireContributionApproval',
  'contributionReclaimDays',
  'reviewGatewayLanguages',
  'householdInviteePolicy',
  'eventInviteePolicy',
  'providerLinkingPolicy',
  'gatewayThrottleMaxWaitHours',
  'pluginReleaseChannels',
  'maxUploadMebibytes',
  'maxOpenUploadsPerUser',
  'uploadIdleExpiryHours',
];

const DAY_COUNTS = ['feedbackReportRetentionDays', 'contributionReclaimDays', 'auditLogRetentionDays'];

describe('UpdateSystemSettingsDto', () => {
  it('accepts an empty patch, since every setting is optional', async () => {
    expect(await keysFor({})).toEqual({});
  });

  it('accepts every setting in one patch', async () => {
    const payload: PlainPayload = {
      name: 'Game Night Server',
      allowPasswordResets: false,
      allowUserRegistration: false,
      allowEmailRegistration: false,
      allowUsernameChange: false,
      feedbackReportRetentionDays: 30,
      feedbackReportServerRedactionEnabled: false,
      requireContributionApproval: true,
      contributionReclaimDays: 7,
      auditLogRetentionDays: 365,
      reviewGatewayLanguages: true,
      householdInviteePolicy: 'Friends',
      eventInviteePolicy: 'Friends',
      gatewayThrottleMaxWaitHours: 48,
      pluginReleaseChannels: ['Stable', 'Beta'],
      maxUploadMebibytes: 2048,
      maxOpenUploadsPerUser: 5,
      uploadIdleExpiryHours: 48,
    };

    expect(await keysFor(payload)).toEqual({});
  });

  it('refuses feedbackRetentionDays, a name no column has (#571)', async () => {
    const { errors } = await validateAsThePipeDoes({ feedbackRetentionDays: 30 });

    expect(errors.map((error) => error.property)).toEqual(['feedbackRetentionDays']);
  });

  it('refuses null for every setting whose column is not nullable', async () => {
    // IsOptional would skip validation for null as well as for an omitted
    // property, and the write would then answer 500 on the column (#571).
    const { errors } = await validateAsThePipeDoes(
      Object.fromEntries(NOT_NULLABLE.map((property) => [property, null])),
    );

    expect(errors.map((error) => error.property).sort()).toEqual([...NOT_NULLABLE].sort());
  });

  it('names a catalog key for a null boolean', async () => {
    expect(await keysFor({ allowPasswordResets: null })).toEqual({
      'allowPasswordResets.isBoolean': 'validation.isBoolean',
    });
  });

  it('accepts null for the audit retention, where it means unlimited', async () => {
    expect(await keysFor({ auditLogRetentionDays: null })).toEqual({});
  });

  describe.each(DAY_COUNTS)('%s', (property) => {
    it.each([1, 36_500])('accepts %p', async (days) => {
      expect(await keysFor({ [property]: days })).toEqual({});
    });

    it.each([
      [0, 'min'],
      [36_501, 'max'],
      [1.5, 'isInt'],
    ])('refuses %p with %s', async (days, constraint) => {
      expect(await keysFor({ [property]: days })).toEqual({
        [`${property}.${constraint}`]: `validation.${constraint}`,
      });
    });
  });

  describe.each(['householdInviteePolicy', 'eventInviteePolicy'])('%s', (property) => {
    it.each(['Public', 'FriendsOfFriends', 'Friends'])('accepts %s', async (level) => {
      expect(await keysFor({ [property]: level })).toEqual({});
    });

    // Household is no reach at all (#495), and Private would turn every invite
    // of the kind off: neither is a policy the server offers.
    it.each(['Household', 'Private', 'Anyone'])('refuses %s', async (level) => {
      expect(await keysFor({ [property]: level })).toEqual({
        [`${property}.isIn`]: 'validation.isIn',
      });
    });

    // The extended network is no invitee policy (#497): at three friendship
    // steps it is close to Public, and an invite that went through would tell
    // the inviter whether the invitee is in their extended network.
    it('refuses ExtendedNetwork for either invitee policy (#497)', async () => {
      expect(await keysFor({ [property]: 'ExtendedNetwork' })).toEqual({
        [`${property}.isIn`]: 'validation.isIn',
      });
    });
  });

  describe('providerLinkingPolicy', () => {
    it('accepts each provider linking policy (#913)', async () => {
      for (const policy of ['SignedIn', 'AutomaticWhenVerified']) {
        expect(await keysFor({ providerLinkingPolicy: policy })).toEqual({});
      }
    });

    it('refuses a provider linking policy it does not know (#913)', async () => {
      expect(await keysFor({ providerLinkingPolicy: 'Automatic' })).toEqual({
        'providerLinkingPolicy.isEnum': 'validation.isEnum',
      });
    });
  });

  describe('pluginReleaseChannels (#1097)', () => {
    it('accepts a set of release channels', async () => {
      for (const channels of [['Stable'], ['Stable', 'Beta'], ['Dev', 'Beta', 'Stable']]) {
        expect(await keysFor({ pluginReleaseChannels: channels })).toEqual({});
      }
    });

    it('refuses an empty set of release channels (#1097)', async () => {
      expect(await keysFor({ pluginReleaseChannels: [] })).toEqual({
        'pluginReleaseChannels.arrayNotEmpty': 'validation.arrayNotEmpty',
      });
    });

    it('refuses a channel twice', async () => {
      expect(await keysFor({ pluginReleaseChannels: ['Beta', 'Beta'] })).toEqual({
        'pluginReleaseChannels.arrayUnique': 'validation.arrayUnique',
      });
    });

    it('refuses a channel it does not know', async () => {
      expect(await keysFor({ pluginReleaseChannels: ['Operator'] })).toEqual({
        'pluginReleaseChannels.isEnum': 'validation.each.isEnum',
      });
    });

    it('refuses a value that is not a list', async () => {
      // The other array rules fire on a string too, so name the one that matters.
      expect(await keysFor({ pluginReleaseChannels: 'Stable' })).toMatchObject({
        'pluginReleaseChannels.isArray': 'validation.isArray',
      });
    });
  });

  describe('gatewayThrottleMaxWaitHours (#928)', () => {
    it.each([1, 24, 168])('accepts %d hours', async (hours) => {
      expect(await keysFor({ gatewayThrottleMaxWaitHours: hours })).toEqual({});
    });

    it.each([
      [0, 'min'],
      [169, 'max'],
      [-1, 'min'],
    ])('refuses %d hours, outside 1 to 168', async (hours, rule) => {
      expect(await keysFor({ gatewayThrottleMaxWaitHours: hours })).toEqual({
        [`gatewayThrottleMaxWaitHours.${rule}`]: `validation.${rule}`,
      });
    });

    it('refuses a fraction of an hour', async () => {
      expect(await keysFor({ gatewayThrottleMaxWaitHours: 1.5 })).toEqual({
        'gatewayThrottleMaxWaitHours.isInt': 'validation.isInt',
      });
    });

    it('refuses a string that is not a number, which the pipe does not coerce to one', async () => {
      const { errors } = await validateAsThePipeDoes({ gatewayThrottleMaxWaitHours: 'a day' });

      expect(errors.map((error) => error.property)).toEqual(['gatewayThrottleMaxWaitHours']);
    });
  });

  describe.each([
    ['maxUploadMebibytes', 1, 1_048_576],
    ['maxOpenUploadsPerUser', 1, 100],
    ['uploadIdleExpiryHours', 1, 720],
  ])('%s (#62)', (property, min, max) => {
    it.each([min, max])('accepts %d', async (value) => {
      expect(await keysFor({ [property]: value })).toEqual({});
    });

    it.each([
      [0, 'min'],
      [-1, 'min'],
      [max + 1, 'max'],
    ])('refuses %d, outside the range', async (value, rule) => {
      expect(await keysFor({ [property]: value })).toEqual({ [`${property}.${rule}`]: `validation.${rule}` });
    });

    it('refuses a fraction', async () => {
      expect(await keysFor({ [property]: 1.5 })).toEqual({ [`${property}.isInt`]: 'validation.isInt' });
    });

    it('reads a numeric string as the number, as the pipe converts it', async () => {
      const { dto, errors } = await validateAsThePipeDoes({ [property]: String(max) });

      expect(errors).toEqual([]);
      expect(dto[property as 'maxUploadMebibytes']).toBe(max);
    });
  });

  describe('name', () => {
    it('is trimmed before its length is measured', async () => {
      const { dto, errors } = await validateAsThePipeDoes({ name: `  ${'a'.repeat(100)}  ` });

      expect(errors).toEqual([]);
      expect(dto.name).toBe('a'.repeat(100));
    });

    it('refuses a name of only spaces', async () => {
      expect(await keysFor({ name: '   ' })).toEqual({ 'name.isNotEmpty': 'validation.isNotEmpty' });
    });

    it('refuses a name longer than 100 characters', async () => {
      expect(await keysFor({ name: 'a'.repeat(101) })).toEqual({ 'name.maxLength': 'validation.maxLength' });
    });
  });

  describe('mail settings (#654)', () => {
    it('accepts a full set (#654)', async () => {
      expect(
        await keysFor({
          smtpHost: 'smtp.example.com',
          smtpPort: 465,
          smtpSecurity: 'ImplicitTls',
          smtpUser: 'mailer',
          smtpPassword: ' pass word ',
          mailFromAddress: 'games@example.com',
          passwordResetLinkLifetimeMinutes: 60,
        }),
      ).toEqual({});
    });

    it.each(['smtpHost', 'smtpUser', 'smtpPassword', 'mailFromAddress'])(
      'accepts null for %s (#654)',
      async (property) => {
        expect(await keysFor({ [property]: null })).toEqual({});
      },
    );

    it('refuses what a mail setting cannot hold (#654)', async () => {
      const refused = [
        { smtpPassword: '' },
        { smtpPort: 0 },
        { smtpPort: 65_536 },
        { smtpSecurity: 'Tls' },
        { mailFromAddress: 'not-an-address' },
        { passwordResetLinkLifetimeMinutes: 14 },
        { passwordResetLinkLifetimeMinutes: 10_081 },
        { smtpHost: '' },
      ];

      for (const payload of refused) {
        const { errors } = await validateAsThePipeDoes(payload);
        expect(errors.map((error) => error.property)).toEqual(Object.keys(payload));
      }
    });

    it('does not trim the password, which may begin or end with a space (#654)', async () => {
      const { dto } = await validateAsThePipeDoes({ smtpPassword: ' x ' });
      expect(dto.smtpPassword).toBe(' x ');
    });

    it('trims the host (#654)', async () => {
      const { dto } = await validateAsThePipeDoes({ smtpHost: ' smtp.example.com ' });
      expect(dto.smtpHost).toBe('smtp.example.com');
    });

    it('bounds the link lifetime at 15 minutes to 7 days (#654)', () => {
      expect(PASSWORD_RESET_LINK_LIFETIME_MINUTES).toEqual({ min: 15, max: 10_080 });
    });
  });

  describe('live date auto-end hours (#1747)', () => {
    it('bounds the length at 1 to 72 hours, as the CHECK constraint does', () => {
      expect(LIVE_DATE_AUTO_END_HOURS).toEqual({ min: 1, max: 72 });
    });

    it.each([1, 12, 72])('accepts %d hours', async (hours) => {
      expect(await keysFor({ liveDateAutoEndHours: hours })).toEqual({});
    });

    it.each([0, 73, 1.5, -1, 'twelve', null])('refuses %p hours', async (hours) => {
      const { errors } = await validateAsThePipeDoes({ liveDateAutoEndHours: hours });
      expect(errors.map((error) => error.property)).toEqual(['liveDateAutoEndHours']);
    });

    // The global pipe converts implicitly, so a numeric string arrives as the
    // number it spells and is then held to the same bounds.
    it('reads a numeric string as the number it spells, then bounds it', async () => {
      const { dto, errors } = await validateAsThePipeDoes({ liveDateAutoEndHours: '12' });
      expect(errors).toEqual([]);
      expect(dto.liveDateAutoEndHours).toBe(12);

      const { errors: tooLong } = await validateAsThePipeDoes({ liveDateAutoEndHours: '73' });
      expect(tooLong.map((error) => error.property)).toEqual(['liveDateAutoEndHours']);
    });
  });

  describe('self check-in hours before the start (#1748)', () => {
    // No earlier than a host may open the date, 12 hours before its start
    // (#1747): an attendee's own check-in opens the date too.
    it('bounds the hours at 0 to 12, as the CHECK constraint does', () => {
      expect(SELF_CHECK_IN_HOURS_BEFORE_START).toEqual({ min: 0, max: 12 });
    });

    it.each([0, 2, 12])('accepts %d hours', async (hours) => {
      expect(await keysFor({ selfCheckInHoursBeforeStart: hours })).toEqual({});
    });

    it.each([-1, 13, 1.5, 'two', null])('refuses %p hours', async (hours) => {
      const { errors } = await validateAsThePipeDoes({ selfCheckInHoursBeforeStart: hours });
      expect(errors.map((error) => error.property)).toEqual(['selfCheckInHoursBeforeStart']);
    });

    // The global pipe converts implicitly, so a numeric string arrives as the
    // number it spells and is then held to the same bounds.
    it('reads a numeric string as the number it spells, then bounds it', async () => {
      const { dto, errors } = await validateAsThePipeDoes({ selfCheckInHoursBeforeStart: '2' });
      expect(errors).toEqual([]);
      expect(dto.selfCheckInHoursBeforeStart).toBe(2);

      const { errors: tooEarly } = await validateAsThePipeDoes({ selfCheckInHoursBeforeStart: '13' });
      expect(tooEarly.map((error) => error.property)).toEqual(['selfCheckInHoursBeforeStart']);
    });
  });
});
