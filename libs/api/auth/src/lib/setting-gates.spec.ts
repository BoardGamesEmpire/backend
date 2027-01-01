import type { PrismaClient } from '@bge/database';
import type { I18nTranslations } from '@bge/i18n';
import { FALLBACK_LOCALE } from '@bge/i18n';
import { Logger } from '@nestjs/common';
import { isAPIError } from 'better-auth/api';
import type { I18nService } from 'nestjs-i18n';
import type { SettingGateDeps, SettingSwitches } from './setting-gates';
import { createSettingGates, fallbackLocaleRenderer, settingGateDeps } from './setting-gates';

const ALL_OPEN: SettingSwitches = {
  allowUserRegistration: true,
  allowEmailRegistration: true,
  allowPasswordResets: true,
  allowUsernameChange: true,
};

/** What a refusal carries on the wire, read off the thrown `APIError`. */
async function refusalOf(attempt: Promise<unknown>): Promise<{ code?: string; message?: string; status: number }> {
  const error = await attempt.then(
    () => {
      throw new Error('expected a refusal, but the gate let the request through');
    },
    (thrown: unknown) => thrown,
  );

  if (!isAPIError(error)) {
    throw error;
  }

  const body = error.body as { code?: string; message?: string } | undefined;
  return { status: error.statusCode, code: body?.code, message: body?.message };
}

describe('createSettingGates', () => {
  let switches: SettingSwitches | null;
  let deps: SettingGateDeps;

  beforeEach(() => {
    switches = { ...ALL_OPEN };
    deps = {
      readSwitches: jest.fn(async () => switches),
      readUsername: jest.fn(async (userId: string) => (userId === 'u1' ? 'alice' : null)),
      render: jest.fn((key: string) => `rendered:${key}`),
    };
  });

  const gates = () => createSettingGates(deps);

  describe('beforeUserCreate (every account creation better-auth makes)', () => {
    it.each(['/sign-up/email', '/sign-in/anonymous', '/callback/:id', '/one-tap/callback'])(
      'lets %s create an account while registration is open',
      async (path) => {
        await expect(gates().beforeUserCreate({}, { path })).resolves.toBeUndefined();
      },
    );

    it.each(['/sign-up/email', '/sign-in/anonymous', '/callback/:id', '/one-tap/callback'])(
      'refuses %s with 403 REGISTRATION_DISABLED while registration is closed',
      async (path) => {
        switches = { ...ALL_OPEN, allowUserRegistration: false };

        await expect(refusalOf(gates().beforeUserCreate({}, { path }))).resolves.toEqual({
          status: 403,
          code: 'REGISTRATION_DISABLED',
          message: 'rendered:errors.auth.registration_disabled',
        });
      },
    );

    // A provider's first sign-in and an anonymous one create users by other
    // means, which the email switch says nothing about (#2083).
    it.each(['/sign-in/anonymous', '/callback/:id', '/one-tap/callback'])(
      'lets %s create an account while only email registration is closed (#2083)',
      async (path) => {
        switches = { ...ALL_OPEN, allowEmailRegistration: false };

        await expect(gates().beforeUserCreate({}, { path })).resolves.toBeUndefined();
      },
    );

    it('lets an admin create an account while registration is closed, without reading the row', async () => {
      switches = { ...ALL_OPEN, allowUserRegistration: false };

      await expect(gates().beforeUserCreate({}, { path: '/admin/create-user' })).resolves.toBeUndefined();
      expect(deps.readSwitches).not.toHaveBeenCalled();
    });

    it('refuses a creation with no endpoint behind it, since nothing says it is an admin one', async () => {
      switches = { ...ALL_OPEN, allowUserRegistration: false };

      await expect(refusalOf(gates().beforeUserCreate({}, null))).resolves.toMatchObject({
        code: 'REGISTRATION_DISABLED',
      });
    });

    it('refuses while the settings row is missing', async () => {
      switches = null;

      await expect(refusalOf(gates().beforeUserCreate({}, { path: '/sign-up/email' }))).resolves.toMatchObject({
        code: 'REGISTRATION_DISABLED',
      });
    });

    it('reads the row on every attempt, so a change applies without a restart', async () => {
      const gate = gates();

      await expect(gate.beforeUserCreate({}, { path: '/sign-up/email' })).resolves.toBeUndefined();

      switches = { ...ALL_OPEN, allowUserRegistration: false };
      await expect(refusalOf(gate.beforeUserCreate({}, { path: '/sign-up/email' }))).resolves.toMatchObject({
        code: 'REGISTRATION_DISABLED',
      });
    });
  });

  describe('beforeUserUpdate (every user update better-auth makes)', () => {
    /** The endpoint context of a signed-in `alice` (`u1`) calling `path`. */
    const signedIn = (path: string) => ({ path, context: { session: { user: { id: 'u1' } } } });

    it('refuses a username change with 403 USERNAME_CHANGE_DISABLED while changes are off', async () => {
      switches = { ...ALL_OPEN, allowUsernameChange: false };

      await expect(refusalOf(gates().beforeUserUpdate({ name: 'mallory' }, signedIn('/update-user')))).resolves.toEqual(
        {
          status: 403,
          code: 'USERNAME_CHANGE_DISABLED',
          message: 'rendered:errors.auth.username_change_disabled',
        },
      );
    });

    it('lets a username change through while changes are on, without looking the user up', async () => {
      await expect(gates().beforeUserUpdate({ name: 'mallory' }, signedIn('/update-user'))).resolves.toBeUndefined();
      expect(deps.readUsername).not.toHaveBeenCalled();
    });

    // A client that saves a whole profile form resends the username it
    // already has. Written back, it would undo an admin's rename that landed
    // between the gate's read and the write. better-auth merges the returned
    // data over the update, so the name must be present and undefined.
    it('lets the current username through while changes are off, leaving it out of the write', async () => {
      switches = { ...ALL_OPEN, allowUsernameChange: false };

      await expect(
        gates().beforeUserUpdate({ name: 'alice', firstName: 'Alice' }, signedIn('/update-user')),
      ).resolves.toStrictEqual({ data: { name: undefined } });
    });

    it('lets profile fields through while changes are off, without reading the row', async () => {
      switches = { ...ALL_OPEN, allowUsernameChange: false };

      await expect(
        gates().beforeUserUpdate({ name: undefined, firstName: 'Alice', image: undefined }, signedIn('/update-user')),
      ).resolves.toBeUndefined();
      expect(deps.readSwitches).not.toHaveBeenCalled();
    });

    it('lets an admin change a username while changes are off', async () => {
      switches = { ...ALL_OPEN, allowUsernameChange: false };

      await expect(
        gates().beforeUserUpdate({ name: 'mallory' }, signedIn('/admin/update-user')),
      ).resolves.toBeUndefined();
    });

    it.each([null, { path: '/verify-email' }, { path: '/sign-in/email' }])(
      'leaves an update from %o alone without reading the row',
      async (context) => {
        switches = null;

        await expect(gates().beforeUserUpdate({ name: 'mallory' }, context)).resolves.toBeUndefined();
        expect(deps.readSwitches).not.toHaveBeenCalled();
      },
    );

    it('refuses a username change while the settings row is missing', async () => {
      switches = null;

      await expect(
        refusalOf(gates().beforeUserUpdate({ name: 'mallory' }, signedIn('/update-user'))),
      ).resolves.toMatchObject({ code: 'USERNAME_CHANGE_DISABLED' });
    });

    // `name: null` included: with no username read, null would otherwise
    // compare equal to it and pass.
    it.each([
      ['no endpoint context', 'alice', { path: '/update-user' }],
      ['no session', 'alice', { path: '/update-user', context: { session: null } }],
      ['no session', null, { path: '/update-user', context: { session: null } }],
      ['no such user', null, { path: '/update-user', context: { session: { user: { id: 'gone' } } } }],
    ])(
      'refuses while changes are off when it cannot read the current username (%s, name %p)',
      async (_case, name, context) => {
        switches = { ...ALL_OPEN, allowUsernameChange: false };

        await expect(refusalOf(gates().beforeUserUpdate({ name }, context))).resolves.toMatchObject({
          code: 'USERNAME_CHANGE_DISABLED',
        });
      },
    );
  });

  describe('beforeRoute (refusals ahead of the route handler)', () => {
    it.each(['/request-password-reset', '/reset-password'])(
      'refuses %s with 403 PASSWORD_RESET_DISABLED while resets are off',
      async (path) => {
        switches = { ...ALL_OPEN, allowPasswordResets: false };

        await expect(refusalOf(gates().beforeRoute({ path }))).resolves.toEqual({
          status: 403,
          code: 'PASSWORD_RESET_DISABLED',
          message: 'rendered:errors.auth.password_reset_disabled',
        });
      },
    );

    it.each(['/request-password-reset', '/reset-password'])('lets %s through while resets are on', async (path) => {
      await expect(gates().beforeRoute({ path })).resolves.toBeUndefined();
    });

    it('refuses email sign-up while registration is closed', async () => {
      switches = { ...ALL_OPEN, allowUserRegistration: false };

      await expect(refusalOf(gates().beforeRoute({ path: '/sign-up/email' }))).resolves.toEqual({
        status: 403,
        code: 'REGISTRATION_DISABLED',
        message: 'rendered:errors.auth.registration_disabled',
      });
    });

    it('refuses email sign-up with a code of its own while only email registration is closed (#2083)', async () => {
      switches = { ...ALL_OPEN, allowEmailRegistration: false };

      await expect(refusalOf(gates().beforeRoute({ path: '/sign-up/email' }))).resolves.toEqual({
        status: 403,
        code: 'EMAIL_REGISTRATION_DISABLED',
        message: 'rendered:errors.auth.email_registration_disabled',
      });
    });

    it.each([
      ['both switches are off', { ...ALL_OPEN, allowUserRegistration: false, allowEmailRegistration: false }],
      ['the settings row is missing', null],
    ])('refuses email sign-up with REGISTRATION_DISABLED while %s (#2083)', async (_state, row) => {
      switches = row;

      await expect(refusalOf(gates().beforeRoute({ path: '/sign-up/email' }))).resolves.toMatchObject({
        code: 'REGISTRATION_DISABLED',
      });
    });

    it('reads the row once for email sign-up, so both switches come from the same moment (#2083)', async () => {
      await gates().beforeRoute({ path: '/sign-up/email' });

      expect(deps.readSwitches).toHaveBeenCalledTimes(1);
    });

    it('lets email sign-up through while registration is open', async () => {
      await expect(gates().beforeRoute({ path: '/sign-up/email' })).resolves.toBeUndefined();
    });

    it.each([
      '/sign-in/email',
      '/get-session',
      '/sign-out',
      '/admin/create-user',
      '/change-password',
      '/admin/set-user-password',
      '/reset-password/:token',
    ])('leaves %s alone without reading the row', async (path) => {
      switches = null;

      await expect(gates().beforeRoute({ path })).resolves.toBeUndefined();
      expect(deps.readSwitches).not.toHaveBeenCalled();
    });

    it('leaves a call with no path alone without reading the row', async () => {
      switches = null;

      await expect(gates().beforeRoute({})).resolves.toBeUndefined();
      expect(deps.readSwitches).not.toHaveBeenCalled();
    });
  });
});

describe('settingGateDeps', () => {
  const prismaReading = (row: SettingSwitches | null, user: { username: string } | null) => ({
    systemSetting: { findUnique: jest.fn().mockResolvedValue(row) },
    user: { findUnique: jest.fn().mockResolvedValue(user) },
  });

  const depsOver = (
    prisma: ReturnType<typeof prismaReading>,
    i18n?: Pick<I18nService<I18nTranslations>, 'translate'>,
  ) => settingGateDeps(prisma as unknown as PrismaClient, i18n as I18nService<I18nTranslations> | undefined);

  it('reads the switches off the singleton row, as discovery does', async () => {
    const prisma = prismaReading(ALL_OPEN, null);

    await expect(depsOver(prisma).readSwitches()).resolves.toEqual(ALL_OPEN);
    expect(prisma.systemSetting.findUnique).toHaveBeenCalledWith({
      where: { singleton: true },
      select: {
        allowUserRegistration: true,
        allowEmailRegistration: true,
        allowPasswordResets: true,
        allowUsernameChange: true,
      },
    });
  });

  it('reads a username from the users table', async () => {
    const prisma = prismaReading(ALL_OPEN, { username: 'alice' });

    await expect(depsOver(prisma).readUsername('u1')).resolves.toBe('alice');
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'u1' }, select: { username: true } });
  });

  it('reads no username for a user that does not exist', async () => {
    await expect(depsOver(prismaReading(ALL_OPEN, null)).readUsername('gone')).resolves.toBeNull();
  });

  describe('render', () => {
    afterEach(() => jest.restoreAllMocks());

    it('renders a refusal in the fallback locale', () => {
      const translate = jest.fn().mockReturnValue('This server is not accepting new accounts');

      expect(depsOver(prismaReading(null, null), { translate }).render('errors.auth.registration_disabled')).toBe(
        'This server is not accepting new accounts',
      );
      expect(translate).toHaveBeenCalledWith('errors.auth.registration_disabled', { lang: FALLBACK_LOCALE });
    });

    it('renders the catalog key without an I18nService, as for the better-auth CLI', () => {
      expect(depsOver(prismaReading(null, null)).render('errors.auth.registration_disabled')).toBe(
        'errors.auth.registration_disabled',
      );
    });

    // A throw here would turn the refusal into a 500.
    it.each([new Error('catalog unreadable'), 'catalog unreadable'])(
      'renders the catalog key, and logs, when the catalog throws %p',
      (thrown) => {
        const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        const translate = jest.fn(() => {
          throw thrown;
        });

        expect(depsOver(prismaReading(null, null), { translate }).render('errors.auth.registration_disabled')).toBe(
          'errors.auth.registration_disabled',
        );
        // An Error carries its stack as the second argument; any other value
        // is one argument with no stack (#1426).
        expect(logged.mock.calls).toEqual([
          thrown instanceof Error
            ? [`Could not render 'errors.auth.registration_disabled': ${thrown.message}`, thrown.stack]
            : [`Could not render 'errors.auth.registration_disabled': ${thrown}`],
        ]);
      },
    );
  });
});

// AuthModule builds the renderer for the sign-out hook and the request handler
// with no logger of its own (#640).
describe('fallbackLocaleRenderer', () => {
  afterEach(() => jest.restoreAllMocks());

  it('logs under its own name when given no logger, and still renders the key', () => {
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const i18n = {
      translate: () => {
        throw new Error('catalog unreadable');
      },
    } as unknown as I18nService<I18nTranslations>;

    expect(fallbackLocaleRenderer(i18n)('errors.auth.sign_out_failed')).toBe('errors.auth.sign_out_failed');
    expect(logged).toHaveBeenCalledWith(
      "Could not render 'errors.auth.sign_out_failed': catalog unreadable",
      expect.stringContaining('catalog unreadable'),
    );
  });
});
