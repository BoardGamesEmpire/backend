import { missingVariables, withEnvironment } from '@bge/testing';
import authConfig from './auth.config';

describe('the auth config', () => {
  it.each(['development', 'test'])('resolves under NODE_ENV=%s with nothing set', (environment) => {
    expect(missingVariables(authConfig, { NODE_ENV: environment })).toEqual([]);
  });

  // A staging server is reachable from outside, so it signs sessions with no
  // published secret. And sign-in fails at an address clients don't reach.
  it.each(['staging', 'production'])(
    'requires BETTER_AUTH_SECRET and BETTER_AUTH_URL under NODE_ENV=%s',
    (environment) => {
      expect(missingVariables(authConfig, { NODE_ENV: environment })).toEqual([
        'BETTER_AUTH_SECRET',
        'BETTER_AUTH_URL',
      ]);
    },
  );

  // Proves the config calls the provider reader: a listed provider with no
  // variables stops the boot and names its four (#912).
  it('requires the variables of every listed sign-in provider (#912)', () => {
    expect(
      missingVariables(authConfig, {
        NODE_ENV: 'staging',
        BETTER_AUTH_SECRET: 'a-long-enough-secret',
        BETTER_AUTH_URL: 'http://localhost',
        OIDC_PROVIDERS: 'a',
      }),
    ).toEqual(['OIDC_A_DISCOVERY_URL', 'OIDC_A_CLIENT_ID', 'OIDC_A_CLIENT_SECRET', 'OIDC_A_DISPLAY_NAME']);
  });

  describe('the trusted origins', () => {
    const REQUIRED = { BETTER_AUTH_SECRET: 'a-long-enough-secret', BETTER_AUTH_URL: 'https://bge.example' };
    const originsWith = (variables: Record<string, string>) =>
      withEnvironment({ ...REQUIRED, ...variables }, () => authConfig().trustedOrigins);

    it.each(['development', 'test'])(
      "are both spellings of this machine, at the api's port, under NODE_ENV=%s (#1507)",
      (environment) => {
        const local = ['http://localhost:{PORT}', 'http://127.0.0.1:{PORT}'];

        expect(originsWith({ NODE_ENV: environment })).toEqual(local);
        expect(originsWith({ NODE_ENV: environment, TRUSTED_ORIGINS: '' })).toEqual(local);
      },
    );

    // Trusting localhost there would trust whatever page a visitor's own
    // machine serves. BETTER_AUTH_URL's origin is trusted anyway (#1507).
    it.each(['staging', 'production'])('are none by default under NODE_ENV=%s (#1507)', (environment) => {
      expect(originsWith({ NODE_ENV: environment })).toEqual([]);
      expect(originsWith({ NODE_ENV: environment, TRUSTED_ORIGINS: '' })).toEqual([]);
    });

    it.each(['development', 'production'])('are the ones listed, under NODE_ENV=%s (#1507)', (environment) => {
      const TRUSTED_ORIGINS = 'https://a.example, https://*.b.example';

      expect(originsWith({ NODE_ENV: environment, TRUSTED_ORIGINS })).toEqual([
        'https://a.example',
        'https://*.b.example',
      ]);
    });
  });

  // With the check off, any page on the same site can write as the user who
  // opened it, so production ignores the setting (#1948).
  describe('DISABLE_ORIGIN_CHECK', () => {
    const isOffWith = (variables: Record<string, string>) =>
      withEnvironment(
        { BETTER_AUTH_SECRET: 'a-long-enough-secret', BETTER_AUTH_URL: 'https://bge.example', ...variables },
        () => authConfig().disableOriginCheck,
      );

    it('turns the origin check off in development (#1948)', () => {
      expect(isOffWith({ NODE_ENV: 'development', DISABLE_ORIGIN_CHECK: 'true' })).toBe(true);
    });

    it('is ignored in production (#1948)', () => {
      expect(isOffWith({ NODE_ENV: 'production', DISABLE_ORIGIN_CHECK: 'true' })).toBe(false);
    });

    it.each(['development', 'production'])(
      'leaves the check on when unset, under NODE_ENV=%s (#1948)',
      (environment) => {
        expect(isOffWith({ NODE_ENV: environment })).toBe(false);
      },
    );
  });
});
