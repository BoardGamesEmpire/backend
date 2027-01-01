import type { DatabaseService } from '@bge/database';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StrandedUserWarning } from './stranded-user-warning';

describe('StrandedUserWarning (#1020)', () => {
  const config = new ConfigService({ auth: { useEmailPasswordAuth: true, oidcProviders: [{ id: 'google' }] } });

  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => jest.restoreAllMocks());

  /** A database where `removed` are the providers no longer listed, with the users each leaves stranded. */
  const databaseWith = (removed: readonly string[], users: { passwordEmails: string[]; strandedByRows: number }) =>
    ({
      account: { groupBy: async () => removed.map((providerId) => ({ providerId })) },
      user: {
        count: async () => users.strandedByRows,
        findMany: async () => users.passwordEmails.map((email) => ({ email })),
      },
    }) as unknown as DatabaseService;

  const line = (stranded: number) =>
    `Users are linked to the sign-in provider "old", which OIDC_PROVIDERS does not list. ` +
    `Of them, ${stranded} can't sign in with a password or a listed provider`;

  it('warns when a removed provider left users with no way to sign in', async () => {
    const db = databaseWith(['old'], { strandedByRows: 2, passwordEmails: [] });

    await new StrandedUserWarning(db, config).warnOfStrandedUsers();

    expect(warn.mock.calls).toEqual([[line(2)]]);
    expect(log).not.toHaveBeenCalled();
  });

  it("counts a user whose password can't be used with their email address", async () => {
    const db = databaseWith(['old'], {
      strandedByRows: 0,
      passwordEmails: ['person@example.test', 'akadmin@localhost'],
    });

    await new StrandedUserWarning(db, config).warnOfStrandedUsers();

    expect(warn.mock.calls).toEqual([[line(1)]]);
  });

  it('only notes a removed provider whose users can all still sign in', async () => {
    const db = databaseWith(['old'], { strandedByRows: 0, passwordEmails: ['person@example.test'] });

    await new StrandedUserWarning(db, config).warnOfStrandedUsers();

    expect(log.mock.calls).toEqual([[line(0)]]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs nothing when every linked provider is listed', async () => {
    const db = databaseWith([], { strandedByRows: 0, passwordEmails: [] });

    await new StrandedUserWarning(db, config).warnOfStrandedUsers();

    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not hold up startup', () => {
    const never = { account: { groupBy: () => new Promise(() => undefined) } } as unknown as DatabaseService;

    expect(new StrandedUserWarning(never, config).onApplicationBootstrap()).toBeUndefined();
  });

  it('logs a failed count, and does not throw', async () => {
    const failing = {
      account: { groupBy: () => Promise.reject(new Error('database is away')) },
    } as unknown as DatabaseService;

    new StrandedUserWarning(failing, config).onApplicationBootstrap();
    await new Promise((resolve) => setImmediate(resolve));

    expect(warn).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      'Could not check for users left without a sign-in method: database is away',
      expect.any(String),
    );
  });
});
