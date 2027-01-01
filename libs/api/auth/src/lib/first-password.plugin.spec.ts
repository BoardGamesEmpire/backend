import { uniqueViolationWithoutMeta } from '@bge/database/testing';
import { betterAuth } from 'better-auth';
import { anonymous, bearer } from 'better-auth/plugins';
import Keyv from 'keyv';
import { firstPassword } from './first-password.plugin';
import { memoryAuthStorage } from './memory-auth-storage.fixture';

const ORIGIN = 'http://localhost:3000';
const A_DAY_SECONDS = 86_400;
const PASSWORD = 'a-long-enough-password';

/** An instance with the plugin, and the bearer and anonymous plugins as in the api. */
function createInstance({ canSignInAgain = true, freshAge = A_DAY_SECONDS, passwordSignIn = true } = {}) {
  return betterAuth({
    telemetry: { enabled: false },
    logger: { disabled: true },
    secret: 'a-test-secret-that-is-long-enough-for-better-auth',
    baseURL: `${ORIGIN}/api/auth`,
    basePath: '/api/auth',
    secondaryStorage: memoryAuthStorage(new Keyv({ throwOnErrors: true })),
    onAPIError: { throw: true },
    emailAndPassword: { enabled: passwordSignIn },
    session: { freshAge },
    plugins: [
      firstPassword({
        passwordSignIn,
        hasWorkingSignInMethod: async () => canSignInAgain,
        render: (key) => `rendered:${key}`,
      }),
      bearer(),
      anonymous(),
    ],
  });
}

type Instance = ReturnType<typeof createInstance>;

/** A user with no password, as a first sign-in through a provider creates one, and a session of theirs. */
async function signedIn(auth: Instance, user: { readonly email?: string; readonly isAnonymous?: boolean } = {}) {
  const context = await auth.$context;
  const created = await context.internalAdapter.createUser(
    { email: 'provider-user@example.test', name: 'provider-user', emailVerified: true, ...user },
    { method: 'admin' },
  );
  const session = await context.internalAdapter.createSession(created.id);

  return { context, userId: created.id, headers: { authorization: `Bearer ${session.token}` } };
}

const addPassword = async (auth: Instance, headers: Record<string, string>, newPassword = PASSWORD) => {
  const response = await auth.handler(
    new Request(`${ORIGIN}/api/auth/set-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ newPassword }),
    }),
  );
  const body = (await response.json()) as { code?: string; message?: string; status?: boolean };

  return { status: response.status, body };
};

describe('firstPassword (#1020)', () => {
  it('adds a password the user can then sign in with', async () => {
    const auth = createInstance();
    const { headers } = await signedIn(auth);

    await expect(addPassword(auth, headers)).resolves.toEqual({ status: 200, body: { status: true } });

    await expect(
      auth.api.signInEmail({ body: { email: 'provider-user@example.test', password: PASSWORD } }),
    ).resolves.toMatchObject({ user: { email: 'provider-user@example.test' } });
  });

  it("leaves the user's other sessions signed in", async () => {
    const auth = createInstance();
    const { context, headers, userId } = await signedIn(auth);
    const other = await context.internalAdapter.createSession(userId);

    await expect(addPassword(auth, headers)).resolves.toMatchObject({ status: 200 });

    for (const session of [headers, { authorization: `Bearer ${other.token}` }]) {
      await expect(auth.api.getSession({ headers: new Headers(session) })).resolves.toMatchObject({
        user: { id: userId },
      });
    }
  });

  it('answers 401 without a session', async () => {
    await expect(addPassword(createInstance(), {})).resolves.toMatchObject({
      status: 401,
      body: { code: 'UNAUTHORIZED' },
    });
  });

  it('refuses a user who already has a password', async () => {
    const auth = createInstance();
    const { headers } = await signedIn(auth);
    await addPassword(auth, headers);

    await expect(addPassword(auth, headers, 'another-long-password')).resolves.toMatchObject({
      status: 400,
      body: { code: 'PASSWORD_ALREADY_SET' },
    });
  });

  it("keeps better-auth's password rules", async () => {
    const auth = createInstance();
    const { headers } = await signedIn(auth);

    await expect(addPassword(auth, headers, 'short')).resolves.toMatchObject({
      status: 400,
      body: { code: 'PASSWORD_TOO_SHORT' },
    });
  });

  it('answers a write that lost to another request as a password already set', async () => {
    const auth = createInstance();
    const { context, headers } = await signedIn(auth);
    jest.spyOn(context.internalAdapter, 'linkAccount').mockRejectedValue(uniqueViolationWithoutMeta());

    await expect(addPassword(auth, headers)).resolves.toMatchObject({
      status: 400,
      body: { code: 'PASSWORD_ALREADY_SET' },
    });
  });

  describe('refusing before better-auth sees the password', () => {
    // A day-old session is stood in for by a fresh age of one second and a clock past it.
    afterEach(() => jest.useRealTimers());

    const ageTheSession = () =>
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'], now: Date.now() + 5_000 });

    const refusal = (code: string, key: string) => ({
      status: 403,
      body: { code, message: `rendered:errors.auth.${key}` },
    });

    it('refuses an anonymous user', async () => {
      const auth = createInstance();
      const { headers } = await signedIn(auth, { isAnonymous: true });

      await expect(addPassword(auth, headers)).resolves.toEqual(
        refusal('PASSWORD_NEEDS_REGISTRATION', 'password_needs_registration'),
      );
    });

    it('refuses a session that did not sign in recently', async () => {
      const auth = createInstance({ freshAge: 1 });
      const { headers } = await signedIn(auth);
      ageTheSession();

      await expect(addPassword(auth, headers)).resolves.toEqual(
        refusal('PASSWORD_NEEDS_RECENT_SIGN_IN', 'password_needs_recent_sign_in'),
      );
    });

    // Someone who signed out to sign in again would have no way back.
    it("doesn't tell someone with no working sign-in method to sign in again", async () => {
      const auth = createInstance({ canSignInAgain: false, freshAge: 1 });
      const { headers } = await signedIn(auth);
      ageTheSession();

      await expect(addPassword(auth, headers)).resolves.toEqual(
        refusal('PASSWORD_NEEDS_OWNER', 'password_needs_owner'),
      );
    });

    it('takes a recent sign-in from someone with no working sign-in method', async () => {
      const auth = createInstance({ canSignInAgain: false });
      const { headers } = await signedIn(auth);

      await expect(addPassword(auth, headers)).resolves.toMatchObject({ status: 200 });
    });

    // Before the session's age: signing in again wouldn't help.
    it('refuses an email address that password sign-in would refuse', async () => {
      const email = 'akadmin@localhost';
      const auth = createInstance({ freshAge: 1 });
      const { headers } = await signedIn(auth, { email });
      ageTheSession();

      await expect(addPassword(auth, headers)).resolves.toEqual(
        refusal('PASSWORD_NEEDS_USABLE_EMAIL', 'password_needs_usable_email'),
      );
      await expect(auth.api.signInEmail({ body: { email, password: PASSWORD } })).rejects.toMatchObject({
        body: { code: 'INVALID_EMAIL' },
      });
    });

    // The server's setting is the answer whoever asks; registering or signing
    // in again wouldn't help.
    it('refuses everyone while password sign-in is off, before the other checks', async () => {
      const auth = createInstance({ passwordSignIn: false, freshAge: 1 });
      const { headers } = await signedIn(auth, { isAnonymous: true });
      ageTheSession();

      await expect(addPassword(auth, headers)).resolves.toEqual(
        refusal('PASSWORD_SIGN_IN_DISABLED', 'password_sign_in_disabled'),
      );
    });
  });
});
