import { PluginReleaseChannel, ProviderLinkingPolicy, Reach } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * What the settings PATCH accepts (#571) and what both settings routes return
 * (#572). The mail settings' writes are `auth/password-reset-mail.spec.ts`'s
 * (#654); here they appear only in the read shape.
 *
 * Every setting can be changed through the PATCH, within the bounds its reader
 * can act on. Anything else answers 400 or 404, never a 500 from the database.
 * The database holds the day counts, the live date length and the self
 * check-in hours to the same bounds, so a write that skips the PATCH is
 * refused too. Neither route
 * publishes the signing secret or the row bookkeeping. The e2e row's
 * `mediaSigningSecret` is null, because no seed sets it, so the tests assert
 * the keys are absent rather than checking a value.
 *
 * Implicit conversion runs before validation, so some wrong types are not
 * refused here (#623). A string sent for a boolean becomes `true`, and `true`
 * sent for a day count that is not nullable becomes 1. `null` is the one value
 * a boolean property can refuse.
 *
 * The settings row is on the isolation sweep's preserved list, so a write here
 * would outlive the test. Each test restores every column the PATCH can write.
 */
describe('system settings update', () => {
  const baseUrl = requireBaseUrl(process.env);
  const SETTINGS_PATH = '/api/system-settings';

  const WRITABLE = {
    name: true,
    allowPasswordResets: true,
    allowUserRegistration: true,
    allowEmailRegistration: true,
    allowUsernameChange: true,
    providerLinkingPolicy: true,
    feedbackReportRetentionDays: true,
    feedbackReportServerRedactionEnabled: true,
    requireContributionApproval: true,
    contributionReclaimDays: true,
    auditLogRetentionDays: true,
    reviewGatewayLanguages: true,
    reviewGatewayPlatforms: true,
    reviewGatewayCategories: true,
    reviewGatewayMechanics: true,
    householdInviteePolicy: true,
    eventInviteePolicy: true,
    liveDateAutoEndHours: true,
    gatewayThrottleMaxWaitHours: true,
    selfCheckInHoursBeforeStart: true,
    pluginReleaseChannels: true,
    maxUploadMebibytes: true,
    maxOpenUploadsPerUser: true,
    uploadIdleExpiryHours: true,
  } as const;

  /**
   * The mail settings both routes publish (#654). The SMTP password is
   * write-only: a read carries `smtpPasswordSet` in its place.
   */
  const MAIL_SETTINGS_READ = [
    'smtpHost',
    'smtpPort',
    'smtpSecurity',
    'smtpUser',
    'mailFromAddress',
    'passwordResetLinkLifetimeMinutes',
    'smtpPasswordSet',
  ];

  const NOT_NULLABLE = Object.keys(WRITABLE).filter((key) => key !== 'auditLogRetentionDays');
  const DAY_COUNTS = ['feedbackReportRetentionDays', 'contributionReclaimDays', 'auditLogRetentionDays'];
  const MAX_DAYS = 36_500;
  const MAX_NAME_LENGTH = 100;
  const LIVE_DATE_MAX_HOURS = 72;
  const UPLOAD_LIMITS = { maxUploadMebibytes: 1_048_576, maxOpenUploadsPerUser: 100, uploadIdleExpiryHours: 720 };
  const SELF_CHECK_IN_MAX_HOURS = 12;

  /** `a`, unless the row already holds it, so the write always changes the value. */
  const differentFrom = <T>(current: T, a: T, b: T) => (current === a ? b : a);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const readSettings = () =>
    db.client.systemSetting.findUniqueOrThrow({
      where: { singleton: true },
      select: { id: true, ...WRITABLE },
    });

  let original: Awaited<ReturnType<typeof readSettings>>;

  beforeEach(async () => {
    original = await readSettings();
  });

  afterEach(async () => {
    const { id, ...settings } = original;
    await db.client.systemSetting.update({ where: { id }, data: settings });
  });

  const patch = (actor: SessionActor, body: object, id = original.id) =>
    request(baseUrl).patch(`${SETTINGS_PATH}/${id}`).set(actor.headers).send(body);

  const expectReadShape = (settings: Record<string, unknown>) => {
    expect(Object.keys(settings).sort()).toEqual(['id', ...Object.keys(WRITABLE), ...MAIL_SETTINGS_READ].sort());
    for (const withheld of ['mediaSigningSecret', 'smtpPassword', 'identifier', 'singleton']) {
      expect(settings).not.toHaveProperty(withheld);
    }
  };

  describe('read shape', () => {
    it('serves the settings without the signing secret or the row bookkeeping, to every staff reader', async () => {
      const [admin, moderator] = await Promise.all([actors.admin(), actors.moderator()]);

      for (const reader of [admin, moderator]) {
        const { body } = await request(baseUrl).get(SETTINGS_PATH).set(reader.headers).expect(200);

        expectReadShape(body.settings);
      }
    });

    it('answers a PATCH with the same shape', async () => {
      const admin = await actors.admin();

      const { body } = await patch(admin, { allowUsernameChange: !original.allowUsernameChange }).expect(200);

      expectReadShape(body.settings);
    });
  });

  describe('writes', () => {
    it('sets every setting, and reads the change back', async () => {
      const admin = await actors.admin();
      const changed = {
        name: differentFrom(original.name, 'Game Night', 'Board Night'),
        allowPasswordResets: !original.allowPasswordResets,
        allowUserRegistration: !original.allowUserRegistration,
        allowEmailRegistration: !original.allowEmailRegistration,
        allowUsernameChange: !original.allowUsernameChange,
        feedbackReportRetentionDays: differentFrom(original.feedbackReportRetentionDays, 7, 8),
        feedbackReportServerRedactionEnabled: !original.feedbackReportServerRedactionEnabled,
        requireContributionApproval: !original.requireContributionApproval,
        contributionReclaimDays: differentFrom(original.contributionReclaimDays, 7, 8),
        auditLogRetentionDays: differentFrom(original.auditLogRetentionDays, 7, 8),
        reviewGatewayLanguages: !original.reviewGatewayLanguages,
        reviewGatewayPlatforms: !original.reviewGatewayPlatforms,
        reviewGatewayCategories: !original.reviewGatewayCategories,
        reviewGatewayMechanics: !original.reviewGatewayMechanics,
        householdInviteePolicy: differentFrom(original.householdInviteePolicy, Reach.Friends, Reach.Public),
        eventInviteePolicy: differentFrom(original.eventInviteePolicy, Reach.Friends, Reach.Public),
        liveDateAutoEndHours: differentFrom(original.liveDateAutoEndHours, 6, 7),
        gatewayThrottleMaxWaitHours: differentFrom(original.gatewayThrottleMaxWaitHours, 48, 72),
        selfCheckInHoursBeforeStart: differentFrom(original.selfCheckInHoursBeforeStart, 0, 5),
        pluginReleaseChannels: [PluginReleaseChannel.Stable, PluginReleaseChannel.Dev],
        maxUploadMebibytes: differentFrom(original.maxUploadMebibytes, 512, 256),
        maxOpenUploadsPerUser: differentFrom(original.maxOpenUploadsPerUser, 5, 6),
        uploadIdleExpiryHours: differentFrom(original.uploadIdleExpiryHours, 48, 72),
        providerLinkingPolicy: differentFrom(
          original.providerLinkingPolicy,
          ProviderLinkingPolicy.AutomaticWhenVerified,
          ProviderLinkingPolicy.SignedIn,
        ),
      };

      const { body } = await patch(admin, changed).expect(200);

      expect(body.settings).toMatchObject(changed);
      await expect(readSettings()).resolves.toEqual({ ...original, ...changed });
    });

    it('accepts FriendsOfFriends for both invitee policies, and reads it back (#496)', async () => {
      const admin = await actors.admin();
      const changed = { householdInviteePolicy: Reach.FriendsOfFriends, eventInviteePolicy: Reach.FriendsOfFriends };

      const { body } = await patch(admin, changed).expect(200);

      expect(body.settings).toMatchObject(changed);
      await expect(readSettings()).resolves.toEqual({ ...original, ...changed });
    });

    it('sets the provider linking policy, and refuses a value it does not know (#913)', async () => {
      const admin = await actors.admin();
      const changed = {
        providerLinkingPolicy: differentFrom(
          original.providerLinkingPolicy,
          ProviderLinkingPolicy.AutomaticWhenVerified,
          ProviderLinkingPolicy.SignedIn,
        ),
      };

      const { body } = await patch(admin, changed).expect(200);

      expect(body.settings).toMatchObject(changed);
      await expect(readSettings()).resolves.toEqual({ ...original, ...changed });

      await patch(admin, { providerLinkingPolicy: 'Automatic' }).expect(400);
      await expect(readSettings()).resolves.toEqual({ ...original, ...changed });

      await patch(admin, { providerLinkingPolicy: original.providerLinkingPolicy }).expect(200);
      await expect(readSettings()).resolves.toEqual(original);
    });

    it('PATCH switches beta on and off (#1097)', async () => {
      const admin = await actors.admin();

      const on = await patch(admin, {
        pluginReleaseChannels: [PluginReleaseChannel.Stable, PluginReleaseChannel.Beta],
      }).expect(200);

      expect(on.body.settings.pluginReleaseChannels).toEqual([PluginReleaseChannel.Stable, PluginReleaseChannel.Beta]);
      await expect(readSettings()).resolves.toEqual({
        ...original,
        pluginReleaseChannels: [PluginReleaseChannel.Stable, PluginReleaseChannel.Beta],
      });

      const off = await patch(admin, { pluginReleaseChannels: [PluginReleaseChannel.Stable] }).expect(200);

      expect(off.body.settings.pluginReleaseChannels).toEqual([PluginReleaseChannel.Stable]);
      await expect(readSettings()).resolves.toEqual({
        ...original,
        pluginReleaseChannels: [PluginReleaseChannel.Stable],
      });
    });

    it('accepts a release channel with no releases yet, such as dev alone (#1097)', async () => {
      const admin = await actors.admin();

      const { body } = await patch(admin, { pluginReleaseChannels: [PluginReleaseChannel.Dev] }).expect(200);

      expect(body.settings.pluginReleaseChannels).toEqual([PluginReleaseChannel.Dev]);
    });

    it('accepts a century for each day count', async () => {
      const admin = await actors.admin();
      const century = Object.fromEntries(DAY_COUNTS.map((key) => [key, MAX_DAYS]));

      await patch(admin, century).expect(200);

      await expect(readSettings()).resolves.toMatchObject(century);
    });

    it('accepts null for the audit retention, which means unlimited', async () => {
      const admin = await actors.admin();
      await db.client.systemSetting.update({ where: { id: original.id }, data: { auditLogRetentionDays: 30 } });

      await patch(admin, { auditLogRetentionDays: null }).expect(200);

      await expect(readSettings()).resolves.toMatchObject({ auditLogRetentionDays: null });
    });

    it('trims the name', async () => {
      const admin = await actors.admin();

      await patch(admin, { name: '  Game Night Server  ' }).expect(200);

      await expect(readSettings()).resolves.toMatchObject({ name: 'Game Night Server' });
    });

    it('accepts a name at the length limit, measured without its padding', async () => {
      const admin = await actors.admin();
      const name = 'x'.repeat(MAX_NAME_LENGTH);

      await patch(admin, { name: `  ${name}  ` }).expect(200);

      await expect(readSettings()).resolves.toMatchObject({ name });
    });

    it('leaves a setting the body omits unchanged', async () => {
      const admin = await actors.admin();

      await patch(admin, { reviewGatewayLanguages: !original.reviewGatewayLanguages }).expect(200);

      await expect(readSettings()).resolves.toEqual({
        ...original,
        reviewGatewayLanguages: !original.reviewGatewayLanguages,
      });
    });
  });

  describe('refusals', () => {
    const expectRefused = async (admin: SessionActor, body: object) => {
      await patch(admin, body).expect(400);

      await expect(readSettings()).resolves.toEqual(original);
    };

    // No route offers the extended network as an invitee policy (#497).
    it.each(['householdInviteePolicy', 'eventInviteePolicy'])(
      'answers 400 to ExtendedNetwork for %s (#497)',
      async (key) => {
        const admin = await actors.admin();

        await expectRefused(admin, { [key]: Reach.ExtendedNetwork });
      },
    );

    it.each(DAY_COUNTS)('answers 400 to %s below one day, past a century, or fractional', async (key) => {
      const admin = await actors.admin();

      for (const value of [0, -1, MAX_DAYS + 1, 1.5]) {
        await expectRefused(admin, { [key]: value });
      }
    });

    it('answers 400 to a live date length below one hour, past three days, or fractional (#1747)', async () => {
      const admin = await actors.admin();

      for (const value of [0, -1, LIVE_DATE_MAX_HOURS + 1, 1.5]) {
        await expectRefused(admin, { liveDateAutoEndHours: value });
      }
    });

    it('answers 400 to self check-in hours below zero, past twelve, or fractional (#1748)', async () => {
      const admin = await actors.admin();

      for (const value of [-1, SELF_CHECK_IN_MAX_HOURS + 1, 1.5]) {
        await expectRefused(admin, { selfCheckInHoursBeforeStart: value });
      }
    });

    it('PATCH refuses an empty set of release channels (#1097)', async () => {
      await expectRefused(await actors.admin(), { pluginReleaseChannels: [] });
    });

    it('PATCH refuses a release channel twice, or one it does not know (#1097)', async () => {
      const admin = await actors.admin();

      await expectRefused(admin, { pluginReleaseChannels: [PluginReleaseChannel.Beta, PluginReleaseChannel.Beta] });
      await expectRefused(admin, { pluginReleaseChannels: ['Operator'] });
    });

    it.each([
      ['maxUploadMebibytes', UPLOAD_LIMITS.maxUploadMebibytes],
      ['maxOpenUploadsPerUser', UPLOAD_LIMITS.maxOpenUploadsPerUser],
      ['uploadIdleExpiryHours', UPLOAD_LIMITS.uploadIdleExpiryHours],
    ])('answers 400 to %s below one, past its ceiling, or fractional (#62)', async (key, max) => {
      const admin = await actors.admin();

      for (const value of [0, -1, max + 1, 1.5]) {
        await expectRefused(admin, { [key]: value });
      }
    });

    it.each(NOT_NULLABLE)('answers 400 to null for %s, whose column is not nullable', async (key) => {
      await expectRefused(await actors.admin(), { [key]: null });
    });

    it.each([
      ['an empty name', { name: '' }],
      ['a blank name', { name: '   ' }],
      ['a name past the length limit', { name: 'x'.repeat(MAX_NAME_LENGTH + 1) }],
      ['the retention under its old name', { feedbackRetentionDays: 30 }],
      // Neither is a policy the server offers.
      ['an invitee policy of Household, which is no longer a reach', { householdInviteePolicy: 'Household' }],
      ['an invitee policy of Private', { householdInviteePolicy: Reach.Private }],
      ['an event invitee policy of Private', { eventInviteePolicy: Reach.Private }],
    ])('answers 400 to %s and writes nothing', async (_, body) => {
      await expectRefused(await actors.admin(), body);
    });

    it('answers 404 to an id that names no settings row', async () => {
      const admin = await actors.admin();
      const id = 'no-such-settings-row';

      const { body } = await patch(admin, { allowUsernameChange: !original.allowUsernameChange }, id).expect(404);

      expect(body.message).toBe(`System settings with ID ${id} not found`);
      await expect(readSettings()).resolves.toEqual(original);
    });
  });

  describe('database bounds', () => {
    it.each(DAY_COUNTS)(
      'refuses %s below one day or past a century, from a write that skips the PATCH',
      async (key) => {
        for (const value of [0, MAX_DAYS + 1]) {
          await expect(
            db.client.systemSetting.update({ where: { id: original.id }, data: { [key]: value } }),
          ).rejects.toThrow(/system_settings_\w+_days_range/);
        }

        await expect(readSettings()).resolves.toEqual(original);
      },
    );

    it('the database refuses an empty set even past the DTO (#1097)', async () => {
      await expect(
        db.client.systemSetting.update({ where: { id: original.id }, data: { pluginReleaseChannels: [] } }),
      ).rejects.toThrow(/system_settings_plugin_release_channels_not_empty/);

      await expect(readSettings()).resolves.toEqual(original);
    });

    it('refuses a live date length below one hour or past three days, from a write that skips the PATCH (#1747)', async () => {
      for (const value of [0, LIVE_DATE_MAX_HOURS + 1]) {
        await expect(
          db.client.systemSetting.update({ where: { id: original.id }, data: { liveDateAutoEndHours: value } }),
        ).rejects.toThrow(/system_settings_live_date_auto_end_hours_range/);
      }

      await expect(readSettings()).resolves.toEqual(original);
    });

    it.each([
      ['maxUploadMebibytes', 'max_upload_mebibytes', UPLOAD_LIMITS.maxUploadMebibytes],
      ['maxOpenUploadsPerUser', 'max_open_uploads_per_user', UPLOAD_LIMITS.maxOpenUploadsPerUser],
      ['uploadIdleExpiryHours', 'upload_idle_expiry_hours', UPLOAD_LIMITS.uploadIdleExpiryHours],
    ])(
      'refuses %s below one or past its ceiling, from a write that skips the PATCH (#62)',
      async (key, column, max) => {
        for (const value of [0, max + 1]) {
          await expect(
            db.client.systemSetting.update({ where: { id: original.id }, data: { [key]: value } }),
          ).rejects.toThrow(new RegExp(`system_settings_${column}_range`));
        }

        await expect(readSettings()).resolves.toEqual(original);
      },
    );

    it('refuses self check-in hours below zero or past twelve, from a write that skips the PATCH (#1748)', async () => {
      for (const value of [-1, SELF_CHECK_IN_MAX_HOURS + 1]) {
        await expect(
          db.client.systemSetting.update({ where: { id: original.id }, data: { selfCheckInHoursBeforeStart: value } }),
        ).rejects.toThrow(/system_settings_self_check_in_hours_before_start_range/);
      }

      await expect(readSettings()).resolves.toEqual(original);
    });
  });
});
