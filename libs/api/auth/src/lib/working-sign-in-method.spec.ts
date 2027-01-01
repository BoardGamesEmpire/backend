import { betterAuth } from 'better-auth';
import { isAPIError } from 'better-auth/api';
import { passwordSignInTakes, workingSignInMethod } from './working-sign-in-method';

describe('workingSignInMethod (#1020)', () => {
  it('matches a stored password and the listed providers while password sign-in is on', () => {
    expect(workingSignInMethod({ passwordSignIn: true, providerIds: ['google'] })).toEqual({
      OR: [{ providerId: 'credential', password: { not: null } }, { providerId: { in: ['google'] } }],
    });
  });

  it('matches no password while password sign-in is off', () => {
    expect(workingSignInMethod({ passwordSignIn: false, providerIds: ['google'] })).toEqual({
      providerId: { in: ['google'] },
    });
  });

  // An empty `OR` can be dropped from a query, which would then match every row.
  it('matches nothing, rather than everything, with no method on', () => {
    expect(workingSignInMethod({ passwordSignIn: false, providerIds: [] })).toEqual({ providerId: { in: [] } });
  });
});

describe('passwordSignInTakes (#1020)', () => {
  // Asked of better-auth itself, so an upgrade that changes its check fails here.
  it.each([
    ['person@example.test', true],
    ['Person@Example.test', true],
    ['akadmin@localhost', false],
    ['jörg@example.test', false],
    ['person@192.0.2.1', false],
  ])("answers for %s as better-auth's password sign-in does", async (email, taken) => {
    const auth = betterAuth({
      telemetry: { enabled: false },
      logger: { disabled: true },
      secret: 'a-test-secret-that-is-long-enough-for-better-auth',
      baseURL: 'http://localhost:3000',
      emailAndPassword: { enabled: true },
    });

    const refusal: unknown = await auth.api.signInEmail({ body: { email, password: 'a-long-enough-password' } }).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (!isAPIError(refusal)) {
      throw new Error('expected an APIError');
    }

    expect(refusal.body?.code).toBe(taken ? 'INVALID_EMAIL_OR_PASSWORD' : 'INVALID_EMAIL');
    expect(passwordSignInTakes(email)).toBe(taken);
  });
});
