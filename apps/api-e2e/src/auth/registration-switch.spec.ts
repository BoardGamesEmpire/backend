import type { Actors } from '@bge/testing-e2e';
import {
  createActors,
  performSignup,
  prepareSignup,
  SIGN_IN_ANONYMOUS_PATH,
  SIGN_UP_EMAIL_PATH,
} from '@bge/testing-e2e';
import request from 'supertest';
import { postToAuth, signInAgain } from '../support/auth-routes';
import { requireBaseUrl } from '../support/e2e-env';
import { useSettingSwitch } from '../support/setting-switch';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

const ADMIN_CREATE_USER_PATH = '/api/auth/admin/create-user';
const CHANGE_PASSWORD_PATH = '/api/auth/change-password';
const DISCOVERY_PATH = '/.well-known/bge-identity';
const SIGN_IN_EMAIL_PATH = '/api/auth/sign-in/email';

const REFUSAL = {
  code: 'REGISTRATION_DISABLED',
  message: 'This server is not accepting new accounts',
};

const EMAIL_REFUSAL = {
  code: 'EMAIL_REGISTRATION_DISABLED',
  message: "This server isn't accepting sign-ups with an email address and password",
};

/**
 * The settings row's registration switch (#585). It used to be stored and
 * enforced nowhere; now every account creation better-auth makes reads it,
 * except an admin's.
 */
describe('the registration switch', () => {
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

  const setRegistration = useSettingSwitch(() => db, 'allowUserRegistration');

  const countUsersWithEmail = (email: string) => db.client.user.count({ where: { email } });

  it('refuses an email sign-up with 403 and creates no account', async () => {
    await setRegistration(false);
    const { body, email } = prepareSignup();

    const response = await postToAuth(baseUrl, SIGN_UP_EMAIL_PATH).send(body);

    expect(response.status).toBe(403);
    expect(response.body).toEqual(REFUSAL);
    await expect(countUsersWithEmail(email)).resolves.toBe(0);
  });

  it('gives a registered email the same answer, so a closed server does not say which emails hold accounts', async () => {
    const existing = await actors.user();
    await setRegistration(false);

    const response = await postToAuth(baseUrl, SIGN_UP_EMAIL_PATH).send(
      prepareSignup({ email: existing.user.email }).body,
    );

    expect(response.status).toBe(403);
    expect(response.body).toEqual(REFUSAL);
  });

  it('refuses an anonymous sign-in, which would create an account', async () => {
    await setRegistration(false);
    const anonymousBefore = await db.client.user.count({ where: { isAnonymous: true } });

    const response = await postToAuth(baseUrl, SIGN_IN_ANONYMOUS_PATH).send({});

    expect(response.status).toBe(403);
    expect(response.body).toEqual(REFUSAL);
    await expect(db.client.user.count({ where: { isAnonymous: true } })).resolves.toBe(anonymousBefore);
  });

  it('still lets an admin create an account', async () => {
    const headers = await signInAgain(baseUrl, await actors.owner());
    await setRegistration(false);
    const { body, email } = prepareSignup();

    const response = await postToAuth(baseUrl, ADMIN_CREATE_USER_PATH)
      .set(headers)
      .send({ email, password: body.password, name: body.name });

    expect(response.status).toBe(200);
    await expect(countUsersWithEmail(email)).resolves.toBe(1);
  });

  it('takes a change on the next request, with no restart', async () => {
    await setRegistration(false);
    await postToAuth(baseUrl, SIGN_UP_EMAIL_PATH).send(prepareSignup().body).expect(403);

    await setRegistration(true);
    await expect(performSignup(baseUrl)).resolves.toMatchObject({ userId: expect.any(String) });
  });

  /**
   * Read once before the change on purpose. A route that opts into the api's
   * response cache repeats its first answer for the TTL, and without the
   * first read the last one would pass with discovery cached.
   */
  it('shows in discovery on the next read', async () => {
    const readDiscovery = async () => (await request(baseUrl).get(DISCOVERY_PATH).expect(200)).body;
    const emailStrategy = (discovery: { strategies: Array<{ type: string }> }) =>
      discovery.strategies.find((strategy) => strategy.type === 'email_and_password');

    const before = await readDiscovery();
    expect(before.bge_anonymous_auth_supported).toBe(true);
    expect(emailStrategy(before)).toMatchObject({ sign_up_disabled: false, sign_up_endpoint: SIGN_UP_EMAIL_PATH });

    await setRegistration(false);

    const after = await readDiscovery();
    expect(after.bge_anonymous_auth_supported).toBe(false);
    expect(emailStrategy(after)).toMatchObject({ sign_up_disabled: true });
    expect(emailStrategy(after)).not.toHaveProperty('sign_up_endpoint');
  });

  // An HTTP cache keeps its copy but revalidates it on every use, so it
  // also sees the change on its next read. An unchanged document answers
  // 304, without its body.
  it('shows in discovery to an HTTP cache when it next revalidates', async () => {
    const first = await request(baseUrl).get(DISCOVERY_PATH).expect(200);
    expect(first.headers['cache-control']).toBe('no-cache');
    const etag: string = first.headers['etag'];
    expect(etag).toEqual(expect.any(String));

    await request(baseUrl).get(DISCOVERY_PATH).set('If-None-Match', etag).expect(304);

    await setRegistration(false);

    const revalidated = await request(baseUrl).get(DISCOVERY_PATH).set('If-None-Match', etag).expect(200);
    expect(revalidated.body.bge_anonymous_auth_supported).toBe(false);
  });

  /**
   * The switch that closes email sign-up alone (#2083). A first sign-in through
   * a provider is `sign-in-provider.spec.ts`'s, and a password reset
   * `password-reset-mail.spec.ts`'s, since each needs that spec's setup.
   */
  describe('while only email registration is closed (#2083)', () => {
    const setEmailRegistration = useSettingSwitch(() => db, 'allowEmailRegistration');

    it('refuses an email sign-up with a code of its own, and creates no user', async () => {
      await setEmailRegistration(false);
      const { body, email } = prepareSignup();

      const response = await postToAuth(baseUrl, SIGN_UP_EMAIL_PATH).send(body);

      expect(response.status).toBe(403);
      expect(response.body).toEqual(EMAIL_REFUSAL);
      await expect(countUsersWithEmail(email)).resolves.toBe(0);
    });

    it('gives a registered email the same answer, so the refusal does not say which emails hold accounts', async () => {
      const existing = await actors.user();
      await setEmailRegistration(false);

      const response = await postToAuth(baseUrl, SIGN_UP_EMAIL_PATH).send(
        prepareSignup({ email: existing.user.email }).body,
      );

      expect(response.status).toBe(403);
      expect(response.body).toEqual(EMAIL_REFUSAL);
    });

    it('says registration is closed when both switches are off', async () => {
      await setRegistration(false);
      await setEmailRegistration(false);

      const response = await postToAuth(baseUrl, SIGN_UP_EMAIL_PATH).send(prepareSignup().body);

      expect(response.status).toBe(403);
      expect(response.body).toEqual(REFUSAL);
    });

    it('lets a registered user sign in with their password and change it', async () => {
      const existing = await actors.user();
      await setEmailRegistration(false);
      const { email } = existing.user;
      const newPassword = 'E2e!Changed12345';

      const headers = await signInAgain(baseUrl, existing);
      await postToAuth(baseUrl, CHANGE_PASSWORD_PATH)
        .set(headers)
        .send({ currentPassword: existing.password, newPassword })
        .expect(200);

      await postToAuth(baseUrl, SIGN_IN_EMAIL_PATH).send({ email, password: newPassword }).expect(200);
      await postToAuth(baseUrl, SIGN_IN_EMAIL_PATH).send({ email, password: existing.password }).expect(401);
    });

    it('still lets an admin create a user', async () => {
      const headers = await signInAgain(baseUrl, await actors.owner());
      await setEmailRegistration(false);
      const { body, email } = prepareSignup();

      const response = await postToAuth(baseUrl, ADMIN_CREATE_USER_PATH)
        .set(headers)
        .send({ email, password: body.password, name: body.name });

      expect(response.status).toBe(200);
      await expect(countUsersWithEmail(email)).resolves.toBe(1);
    });

    it('still lets someone sign in anonymously, which creates an anonymous user', async () => {
      await setEmailRegistration(false);

      const response = await postToAuth(baseUrl, SIGN_IN_ANONYMOUS_PATH).send({});

      expect(response.status).toBe(200);
      await expect(db.client.user.count({ where: { id: response.body.user.id, isAnonymous: true } })).resolves.toBe(1);
    });

    it('shows in discovery for email alone: every sign-in provider and anonymous sign-in stay open', async () => {
      await setEmailRegistration(false);

      const { body } = await request(baseUrl).get(DISCOVERY_PATH).expect(200);
      const strategies: ReadonlyArray<{ sign_up_disabled: boolean; type: string }> = body.strategies;
      const email = strategies.find(({ type }) => type === 'email_and_password');
      const providers = strategies.filter(({ type }) => type === 'oidc');

      expect(email).toMatchObject({ sign_up_disabled: true, sign_in_endpoint: SIGN_IN_EMAIL_PATH });
      expect(email).not.toHaveProperty('sign_up_endpoint');
      expect(providers).not.toHaveLength(0);
      expect(providers.filter((provider) => provider.sign_up_disabled)).toEqual([]);
      expect(body.bge_anonymous_auth_supported).toBe(true);
    });
  });
});
