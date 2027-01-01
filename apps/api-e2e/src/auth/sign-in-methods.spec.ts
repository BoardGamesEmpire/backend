import type { Actors } from '@bge/testing-e2e';
import { createActors, pollUntil, SIGN_IN_ANONYMOUS_PATH } from '@bge/testing-e2e';
import { stopChild } from '@bge/testing-e2e/child-process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { LaunchedApi } from '../support/api-launch';
import { launchApi } from '../support/api-launch';
import { postToAuth, signInAgain } from '../support/auth-routes';
import { FAKE_PROVIDER_ID, LENIENT_FAKE_PROVIDER_ID, requireBaseUrl } from '../support/e2e-env';
import { expectLockWaiter, withBarrier } from '../support/lock-barrier';
import { ageStoredSession } from '../support/session-age';
import { sessionCookieOf, signInThroughProvider } from '../support/sign-in-provider';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

const SET_PASSWORD_PATH = '/api/auth/set-password';
const SIGN_IN_PATH = '/api/auth/sign-in/email';
const UNLINK_PATH = '/api/auth/unlink-account';
const A_DAY_AND_AN_HOUR_MS = 25 * 60 * 60 * 1000;
const PASSWORD = 'a-first-password-of-their-own';

/** A provider users were linked to before the operator took it out of `OIDC_PROVIDERS`. */
const REMOVED_PROVIDER_ID = 'removed-provider';

const LAST_METHOD_BODY = {
  code: 'FAILED_TO_UNLINK_LAST_ACCOUNT',
  message:
    "This can't be unlinked, because you'd have no other way to sign in to this server. Add another sign-in method first, then unlink it",
};

/** The session token a credential names: the part before its signature, which the store is keyed on. */
const sessionToken = (credential: string) => decodeURIComponent(credential).split('.')[0];

/**
 * Keeping a way to sign in (#1020): a first password for someone who
 * registered through a sign-in provider, and an unlink that counts only the
 * sign-in methods this server accepts.
 */
describe('keeping a working sign-in method (#1020)', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const methodsOf = (userId: string) =>
    db.client.account.findMany({
      where: { userId },
      select: { id: true, providerId: true },
      orderBy: { providerId: 'asc' },
    });

  const methodOf = (userId: string, providerId: string) =>
    db.client.account.findFirstOrThrow({ where: { userId, providerId }, select: { id: true } });

  /** Registers someone through the fake provider, which leaves them no password, and signs them in by cookie. */
  const providerUser = async (domain = 'e2e.invalid') => {
    const sub = randomUUID();
    const email = `e2e-methods-${sub}@${domain}`;
    const { cookie } = await signInThroughProvider(baseUrl, { sub, email, email_verified: true });
    const { id } = await db.client.user.findUniqueOrThrow({ where: { email }, select: { id: true } });

    return { id, email, cookie, headers: { Cookie: cookie } };
  };

  const link = async (headers: Record<string, string>, providerId: string) => {
    const sub = randomUUID();
    await signInThroughProvider(
      baseUrl,
      { sub, email: `e2e-methods-${sub}@e2e.invalid`, email_verified: true },
      { linkWith: headers, providerId },
    );
  };

  /** Links a provider the server no longer lists: linked while it was, then renamed in the row. */
  const linkRemoved = async (userId: string, headers: Record<string, string>) => {
    await link(headers, LENIENT_FAKE_PROVIDER_ID);
    const { id } = await methodOf(userId, LENIENT_FAKE_PROVIDER_ID);
    await db.client.account.update({ where: { id }, data: { providerId: REMOVED_PROVIDER_ID } });

    return id;
  };

  /** Makes every sign-in method a user has one the server no longer lists. */
  const removeProviders = (userId: string) =>
    db.client.account.updateMany({ where: { userId }, data: { providerId: REMOVED_PROVIDER_ID } });

  /** Gives a user a password row, as the Owner's `/admin/set-user-password` does whatever their email. */
  const storePassword = (userId: string) =>
    db.client.account.create({ data: { userId, providerId: 'credential', accountId: userId, password: 'a-hash' } });

  describe('adding a first password', () => {
    it('lets someone who registered through a provider sign in with a password too', async () => {
      const user = await providerUser();

      const response = await postToAuth(baseUrl, SET_PASSWORD_PATH).set(user.headers).send({ newPassword: PASSWORD });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ status: true });
      const signIn = await postToAuth(baseUrl, SIGN_IN_PATH).send({ email: user.email, password: PASSWORD });
      expect(signIn.status).toBe(200);
      expect(signIn.body.user.id).toBe(user.id);
    });

    it('takes a bearer session, as a native app sends one', async () => {
      const user = await actors.user();
      await link(user.headers, FAKE_PROVIDER_ID);
      await db.client.account.deleteMany({ where: { userId: user.user.id, providerId: 'credential' } });

      await postToAuth(baseUrl, SET_PASSWORD_PATH).set(user.headers).send({ newPassword: PASSWORD }).expect(200);

      await postToAuth(baseUrl, SIGN_IN_PATH).send({ email: user.user.email, password: PASSWORD }).expect(200);
    });

    it('answers 401 without a session', async () => {
      await postToAuth(baseUrl, SET_PASSWORD_PATH).send({ newPassword: PASSWORD }).expect(401);
    });

    it('refuses someone who has a password, and keeps it', async () => {
      const user = await actors.user();

      const response = await postToAuth(baseUrl, SET_PASSWORD_PATH).set(user.headers).send({ newPassword: PASSWORD });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('PASSWORD_ALREADY_SET');
      await postToAuth(baseUrl, SIGN_IN_PATH).send({ email: user.user.email, password: user.password }).expect(200);
    });

    it('refuses a session signed in more than a day ago', async () => {
      const user = await providerUser();
      await ageStoredSession(sessionToken(user.cookie.slice(user.cookie.indexOf('=') + 1)), A_DAY_AND_AN_HOUR_MS);

      const response = await postToAuth(baseUrl, SET_PASSWORD_PATH).set(user.headers).send({ newPassword: PASSWORD });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        code: 'PASSWORD_NEEDS_RECENT_SIGN_IN',
        message: 'Adding a password needs a recent sign-in. Sign in again, then add it',
      });
      await expect(methodsOf(user.id)).resolves.toMatchObject([{ providerId: FAKE_PROVIDER_ID }]);
    });

    // Signing out to sign in again would lock them out for good.
    it('tells someone whose only provider was removed to stay signed in, once their session is old', async () => {
      const user = await providerUser();
      await removeProviders(user.id);
      await ageStoredSession(sessionToken(user.cookie.slice(user.cookie.indexOf('=') + 1)), A_DAY_AND_AN_HOUR_MS);

      const response = await postToAuth(baseUrl, SET_PASSWORD_PATH).set(user.headers).send({ newPassword: PASSWORD });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        code: 'PASSWORD_NEEDS_OWNER',
        message:
          "Adding a password needs a recent sign-in, but you have no password or sign-in provider that works on this server. Stay signed in, and ask the server's Owner to set a password for you",
      });
    });

    it("refuses someone whose email address password sign-in doesn't take", async () => {
      const user = await providerUser('localhost');

      const response = await postToAuth(baseUrl, SET_PASSWORD_PATH).set(user.headers).send({ newPassword: PASSWORD });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        code: 'PASSWORD_NEEDS_USABLE_EMAIL',
        message:
          "Your email address can't be used to sign in with a password. Ask the server's Owner to change it, then add a password",
      });
      await expect(methodsOf(user.id)).resolves.toMatchObject([{ providerId: FAKE_PROVIDER_ID }]);
      const signIn = await postToAuth(baseUrl, SIGN_IN_PATH).send({ email: user.email, password: PASSWORD });
      expect(signIn.body.code).toBe('INVALID_EMAIL');
    });

    it('takes a password once the Owner has corrected the email address', async () => {
      const ownerHeaders = await signInAgain(baseUrl, await actors.owner());
      const user = await providerUser('localhost');
      const email = `e2e-methods-${randomUUID()}@e2e.invalid`;

      await postToAuth(baseUrl, '/api/auth/admin/update-user')
        .set(ownerHeaders)
        .send({ userId: user.id, data: { email } })
        .expect(200);

      await postToAuth(baseUrl, SET_PASSWORD_PATH).set(user.headers).send({ newPassword: PASSWORD }).expect(200);
      await postToAuth(baseUrl, SIGN_IN_PATH).send({ email, password: PASSWORD }).expect(200);
    });

    it('refuses an anonymous user', async () => {
      const signedIn = await postToAuth(baseUrl, SIGN_IN_ANONYMOUS_PATH).send({}).expect(200);

      const response = await postToAuth(baseUrl, SET_PASSWORD_PATH)
        .set({ Cookie: sessionCookieOf(signedIn.headers['set-cookie']) })
        .send({ newPassword: PASSWORD });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        code: 'PASSWORD_NEEDS_REGISTRATION',
        message: 'Only a registered user can add a password. Create an account, then add it',
      });
    });

    // Both requests find no password, then write one. The first write waits for
    // the user's row, which the test holds, in its foreign key check; the
    // second waits for the first, in the unique index.
    it('keeps one password when two requests add one at once', async () => {
      const user = await providerUser();
      const passwords = ['the-first-of-two-passwords', 'the-second-of-two-passwords'];

      const responses = await withBarrier(async (barrier) => {
        await barrier.holder.begin();
        await barrier.holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id]);

        const both = Promise.all(
          passwords.map((newPassword) =>
            postToAuth(baseUrl, SET_PASSWORD_PATH).set(user.headers).send({ newPassword }),
          ),
        );
        const first = await expectLockWaiter(barrier, {
          description: 'one password write',
          heldBy: barrier.holder.pid,
        });
        await expectLockWaiter(barrier, { description: 'the other password write', heldBy: first.pid });
        await barrier.holder.commit();

        return both;
      });

      expect(responses.map(({ status }) => status).sort()).toEqual([200, 400]);
      expect(responses.find(({ status }) => status === 400)?.body.code).toBe('PASSWORD_ALREADY_SET');
      const kept = passwords[responses.findIndex(({ status }) => status === 200)];
      await postToAuth(baseUrl, SIGN_IN_PATH).send({ email: user.email, password: kept }).expect(200);
    });
  });

  describe('unlinking a sign-in method', () => {
    it('unlinks a provider the server no longer lists while another method works', async () => {
      const user = await actors.user();
      const removedId = await linkRemoved(user.user.id, user.headers);

      const response = await postToAuth(baseUrl, UNLINK_PATH).set(user.headers).send({ accountId: removedId });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ status: true });
      await expect(methodsOf(user.user.id)).resolves.toMatchObject([{ providerId: 'credential' }]);
    });

    it('refuses to unlink the last listed provider when the other is no longer listed', async () => {
      const user = await providerUser();
      await linkRemoved(user.id, user.headers);
      const { id } = await methodOf(user.id, FAKE_PROVIDER_ID);

      const response = await postToAuth(baseUrl, UNLINK_PATH).set(user.headers).send({ accountId: id });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(LAST_METHOD_BODY);
      await expect(methodsOf(user.id)).resolves.toHaveLength(2);
    });

    it("doesn't count a password the user's email address can't sign in with", async () => {
      const user = await providerUser('localhost');
      await storePassword(user.id);
      const { id } = await methodOf(user.id, FAKE_PROVIDER_ID);

      const response = await postToAuth(baseUrl, UNLINK_PATH).set(user.headers).send({ accountId: id });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(LAST_METHOD_BODY);
      await expect(methodsOf(user.id)).resolves.toHaveLength(2);
    });

    it("still answers ACCOUNT_NOT_FOUND for a method that isn't the user's", async () => {
      const user = await actors.user();
      await link(user.headers, FAKE_PROVIDER_ID);
      const someoneElse = await providerUser();
      const { id } = await methodOf(someoneElse.id, FAKE_PROVIDER_ID);

      const response = await postToAuth(baseUrl, UNLINK_PATH).set(user.headers).send({ accountId: id });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('ACCOUNT_NOT_FOUND');
      await expect(methodsOf(someoneElse.id)).resolves.toHaveLength(1);
    });

    // Each request found two methods before it came to unlink one. They queue
    // on the user's row, so the second counts what the first left.
    it('leaves one method when two unlinks run at once', async () => {
      const user = await providerUser();
      await link(user.headers, LENIENT_FAKE_PROVIDER_ID);
      const methods = await methodsOf(user.id);
      expect(methods).toHaveLength(2);

      const responses = await withBarrier(async (barrier) => {
        await barrier.holder.begin();
        await barrier.holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id]);

        const both = Promise.all(
          methods.map(({ id }) => postToAuth(baseUrl, UNLINK_PATH).set(user.headers).send({ accountId: id })),
        );
        const first = await expectLockWaiter(barrier, { description: 'one unlink', heldBy: barrier.holder.pid });
        await expectLockWaiter(barrier, { description: 'the other unlink', heldBy: first.pid });
        await barrier.holder.commit();

        return both;
      });

      expect(responses.map(({ status }) => status).sort()).toEqual([200, 400]);
      expect(responses.find(({ status }) => status === 400)?.body).toEqual(LAST_METHOD_BODY);
      await expect(methodsOf(user.id)).resolves.toHaveLength(1);
    });
  });

  /**
   * What depends on the api's settings at startup, on an api of its own. It
   * shares the suite's database and Redis, so a session from one works on the
   * other.
   */
  describe('on an api started with other settings', () => {
    let directories: string[];
    let api: LaunchedApi | undefined;

    beforeEach(async () => {
      api = undefined;
      directories = [
        await mkdtemp(path.join(tmpdir(), 'bge-e2e-sign-in-methods-media-')),
        await mkdtemp(path.join(tmpdir(), 'bge-e2e-sign-in-methods-plugins-')),
      ];
    });

    afterEach(async () => {
      await stopChild(api?.child);
      await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
    });

    const launch = async (env: Record<string, string>, onLine?: (line: string) => void) => {
      api = await launchApi({ ...process.env, ...env }, directories[0], directories[1], onLine);

      return api.baseUrl;
    };

    it("doesn't count a password, or let anyone add one, while password sign-in is off", async () => {
      const withPassword = await actors.user();
      await link(withPassword.headers, FAKE_PROVIDER_ID);
      const withoutPassword = await providerUser();
      const url = await launch({ USE_EMAIL_PASSWORD_AUTH: 'false' });

      const { id } = await methodOf(withPassword.user.id, FAKE_PROVIDER_ID);
      const unlink = await postToAuth(url, UNLINK_PATH).set(withPassword.headers).send({ accountId: id });
      expect(unlink.status).toBe(400);
      expect(unlink.body).toEqual(LAST_METHOD_BODY);
      await expect(methodsOf(withPassword.user.id)).resolves.toHaveLength(2);

      const add = await postToAuth(url, SET_PASSWORD_PATH).set(withoutPassword.headers).send({ newPassword: PASSWORD });
      expect(add.status).toBe(403);
      expect(add.body).toEqual({
        code: 'PASSWORD_SIGN_IN_DISABLED',
        message: "This server doesn't accept passwords, so you can't add one",
      });
      await expect(methodsOf(withoutPassword.id)).resolves.toHaveLength(1);
    });

    it('logs at startup how many users a removed provider left with no way to sign in', async () => {
      // First, because the helper makes the server's first user the Owner.
      const withPassword = await actors.user();
      await linkRemoved(withPassword.user.id, withPassword.headers);
      const stranded = await providerUser();
      await removeProviders(stranded.id);
      const withUnusablePassword = await providerUser('localhost');
      await removeProviders(withUnusablePassword.id);
      await storePassword(withUnusablePassword.id);
      const withListedProvider = await providerUser();
      await linkRemoved(withListedProvider.id, withListedProvider.headers);

      const lines: string[] = [];
      await launch({}, (line) => lines.push(line));

      const line = await pollUntil(async () => lines.find((entry) => entry.includes(REMOVED_PROVIDER_ID)), {
        description: 'the api to log the removed provider',
      });
      expect(line).toContain("2 can't sign in with a password or a listed provider");
      for (const { id, email } of [stranded, withUnusablePassword]) {
        expect(line).not.toContain(id);
        expect(line).not.toContain(email);
      }

      expect(lines.filter((entry) => entry.includes('which OIDC_PROVIDERS does not list'))).toHaveLength(1);
    });
  });
});
