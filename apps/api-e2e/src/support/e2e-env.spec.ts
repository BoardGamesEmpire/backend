import { environments, splitTrimFilter } from '@bge/env';
import type { RedisEndpoint } from './e2e-env';
import {
  API_CONFIGURED_SERVER_NAME,
  API_HEALTH_CHECK_URLS_VAR,
  API_NODE_ENV,
  API_OPERATIONAL_PORT_VAR,
  API_OPERATIONAL_SOURCES_VAR,
  API_PORT_VAR,
  API_THROTTLE_LIMIT,
  API_THROTTLE_TTL_MS,
  apiEnvOverrides,
  decideProvisioning,
  E2E_BASE_URL_VAR,
  E2E_DATABASE_URL_VAR,
  E2E_MAILPIT_VAR,
  E2E_OPERATIONAL_URL_VAR,
  E2E_OWNS_REDIS_VAR,
  E2E_REDIS_SERVER_VAR,
  E2E_REDIS_URL_VAR,
  fakeProviderEnv,
  LOOPBACK_OPERATIONAL_SOURCES,
  NO_HEALTH_CHECK_URLS,
  parseRedisUrl,
  REDIS_ENV_DATABASES,
  REDIS_ENV_PREFIXES,
  redisEnvOverrides,
  redisOwnershipOverride,
  requireBaseUrl,
  requireMailpit,
  requireOperationalUrl,
  schemaFromDatabaseUrl,
  workerEnvOverrides,
} from './e2e-env';

describe('e2e-env (pure logic)', () => {
  describe('decideProvisioning', () => {
    it('defaults both dependencies to containers', () => {
      expect(decideProvisioning({})).toEqual({
        database: { mode: 'container' },
        redis: { mode: 'container' },
      });
    });

    it('treats blank escape hatches as unset', () => {
      const decision = decideProvisioning({ [E2E_DATABASE_URL_VAR]: '   ', [E2E_REDIS_URL_VAR]: '' });

      expect(decision.database).toEqual({ mode: 'container' });
      expect(decision.redis).toEqual({ mode: 'container' });
    });

    it('routes each dependency independently through its escape hatch', () => {
      const decision = decideProvisioning({
        [E2E_DATABASE_URL_VAR]: 'postgresql://bge:pw@localhost:5433/e2e',
      });

      expect(decision.database).toEqual({ mode: 'external', url: 'postgresql://bge:pw@localhost:5433/e2e' });
      expect(decision.redis).toEqual({ mode: 'container' });
    });

    it('refuses a Redis-compatible server name beside an external Redis, naming both variables (#462)', () => {
      // The URL sends the suite to a Redis-compatible server the harness did
      // not start, so the run would report the named one while testing
      // whatever the URL is.
      const both = { [E2E_REDIS_URL_VAR]: 'redis://h:1', [E2E_REDIS_SERVER_VAR]: 'valkey' };

      expect(() => decideProvisioning(both)).toThrow(new RegExp(E2E_REDIS_URL_VAR));
      expect(() => decideProvisioning(both)).toThrow(new RegExp(E2E_REDIS_SERVER_VAR));
    });
  });

  describe('parseRedisUrl', () => {
    it('parses host, port, and credentials', () => {
      expect(parseRedisUrl('redis://default:s3cret@redis.local:6380')).toEqual<RedisEndpoint>({
        host: 'redis.local',
        port: 6380,
        username: 'default',
        password: 's3cret',
        tls: false,
      });
    });

    it('defaults the port and empty credentials', () => {
      expect(parseRedisUrl('redis://redis.local')).toEqual<RedisEndpoint>({
        host: 'redis.local',
        port: 6379,
        username: '',
        password: '',
        tls: false,
      });
    });

    it('enables TLS for rediss://', () => {
      expect(parseRedisUrl('rediss://redis.local:7000').tls).toBe(true);
    });

    it('rejects non-redis protocols loudly', () => {
      expect(() => parseRedisUrl('http://redis.local:6379')).toThrow(/redis:\/\/ or rediss:\/\//);
    });

    it('percent-decodes credentials', () => {
      // WHATWG URL hands back userinfo STILL ENCODED, so decoding is
      // required, not redundant: '@' must be written '%40' (unescaped it
      // would terminate the userinfo), and forwarding the literal '%40'
      // to Redis would fail AUTH.
      const endpoint = parseRedisUrl('redis://us%3Aer:p%40ss@redis.local:6379');

      expect(endpoint.username).toBe('us:er');
      expect(endpoint.password).toBe('p@ss');
    });

    it('names the variable and the fix when an escape is malformed', () => {
      // A lone '%' makes decodeURIComponent throw 'URI malformed', which
      // identifies neither the input nor the remedy.
      expect(() => parseRedisUrl('redis://u:p%ss@redis.local:6379')).toThrow(/malformed percent-escape/);
      expect(() => parseRedisUrl('redis://u:p%ss@redis.local:6379')).toThrow(new RegExp(E2E_REDIS_URL_VAR));
    });

    it('rejects a database index in the URL', () => {
      // The harness assigns per-connection databases itself; a single URL
      // index would collapse all three logical connections onto one.
      expect(() => parseRedisUrl('redis://redis.local:6379/4')).toThrow(/database index/);
    });
  });

  describe('redisEnvOverrides', () => {
    it('overrides the full connection tuple for every prefix', () => {
      const overrides = redisEnvOverrides({
        host: '127.0.0.1',
        port: 49153,
        username: '',
        password: '',
        tls: false,
      });

      for (const prefix of REDIS_ENV_PREFIXES) {
        expect(overrides[`${prefix}HOST`]).toBe('127.0.0.1');
        expect(overrides[`${prefix}PORT`]).toBe('49153');
        expect(overrides[`${prefix}USERNAME`]).toBe('');
        expect(overrides[`${prefix}PASSWORD`]).toBe('');
        expect(overrides[`${prefix}TLS_ENABLED`]).toBe('false');
      }
    });

    it('pins each connection to its config-default logical database', () => {
      // Without this, a developer's .env (REDIS_BULLMQ_DATABASE=5) reaches
      // the API child while test-side helpers target the default — the two
      // sides silently inspect different logical databases.
      const overrides = redisEnvOverrides({ host: 'h', port: 1, username: '', password: '', tls: false });

      expect(overrides['REDIS_DATABASE']).toBe(String(REDIS_ENV_DATABASES['REDIS_']));
      expect(overrides['REDIS_WEBSOCKET_DATABASE']).toBe(String(REDIS_ENV_DATABASES['REDIS_WEBSOCKET_']));
      expect(overrides['REDIS_BULLMQ_DATABASE']).toBe(String(REDIS_ENV_DATABASES['REDIS_BULLMQ_']));
    });

    it('carries credentials and TLS from an external endpoint', () => {
      const overrides = redisEnvOverrides({
        host: 'redis.internal',
        port: 6379,
        username: 'app',
        password: 'pw',
        tls: true,
      });

      expect(overrides['REDIS_BULLMQ_USERNAME']).toBe('app');
      expect(overrides['REDIS_BULLMQ_PASSWORD']).toBe('pw');
      expect(overrides['REDIS_WEBSOCKET_TLS_ENABLED']).toBe('true');
    });
  });
  describe('redisOwnershipOverride', () => {
    it('claims ownership of a harness-provisioned container', () => {
      expect(redisOwnershipOverride('container')).toEqual({ [E2E_OWNS_REDIS_VAR]: 'true' });
    });

    it('publishes NON-ownership for an external server rather than staying silent', () => {
      // Leaving the variable untouched here was the defect: an inherited
      // 'true' (exported in a shell, left in .env, or set by an earlier
      // container-mode run in the same process) would survive and
      // authorize the destructive helpers against a Redis the harness does not own.
      expect(redisOwnershipOverride('external')).toEqual({ [E2E_OWNS_REDIS_VAR]: 'false' });
    });
  });

  describe('apiEnvOverrides', () => {
    const baseUrl = 'http://127.0.0.1:41234';
    const PLUGINS_ROOT = '/tmp/bge-e2e-plugins-test';
    const MEDIA_ROOT = '/tmp/bge-e2e-media-test';
    const addresses = {
      baseUrl,
      mediaRoot: MEDIA_ROOT,
      operationalPort: 41235,
      pluginsRoot: PLUGINS_ROOT,
      port: 41234,
    };

    it('gives the API the plugins root the harness made, not its default inside the checkout (#1094)', () => {
      expect(apiEnvOverrides(addresses).PLUGINS_ROOT).toBe(PLUGINS_ROOT);
    });

    it('pins MEDIA_LOCAL_DISK_ROOT to the harness media root, not the shared /tmp default (#284)', () => {
      expect(apiEnvOverrides(addresses).MEDIA_LOCAL_DISK_ROOT).toBe(MEDIA_ROOT);
    });

    it('binds the API to the port the harness reserved', () => {
      expect(apiEnvOverrides(addresses)[API_PORT_VAR]).toBe('41234');
    });

    it('names no URL for the full health report to ping, with a value that is set (#1511)', () => {
      const value = apiEnvOverrides(addresses)[API_HEALTH_CHECK_URLS_VAR];

      // Empty would read as unset, and the .env or the default would fill it.
      expect(value).toBe(NO_HEALTH_CHECK_URLS);
      expect(value.trim()).not.toBe('');
      // What health.config.ts makes of it: no URL at all.
      expect(splitTrimFilter(value)).toEqual([]);
    });

    it('binds the operational routes to the second port the harness reserved, not the 33334 default (#1511)', () => {
      expect(apiEnvOverrides(addresses)[API_OPERATIONAL_PORT_VAR]).toBe('41235');
    });

    // Naming any range replaces the default list, so an inherited one without
    // loopback would refuse the suite's own operational requests (#1511).
    it('admits loopback, and only loopback, to the operational port (#1511)', () => {
      const sources = apiEnvOverrides(addresses)[API_OPERATIONAL_SOURCES_VAR];

      expect(sources).toBe(LOOPBACK_OPERATIONAL_SOURCES);
      expect(splitTrimFilter(sources)).toEqual(['127.0.0.0/8', '::1/128']);
    });

    it('pins NODE_ENV to a value system.config.ts accepts', () => {
      // A value outside the valid set exits the API during ConfigModule
      // validation and surfaces only as a readiness timeout. Pinning here makes
      // the child's boot contract independent of whatever the runner, Jest, or
      // a developer's shell happens to hold.
      expect(apiEnvOverrides(addresses).NODE_ENV).toBe(API_NODE_ENV);
      expect(environments).toContain(API_NODE_ENV);
    });

    it('points BetterAuth at the ephemeral origin rather than the .env default', () => {
      // .env.example hard-codes port 33333; inheriting it leaves BetterAuth
      // minting absolute URLs for a server that is not the one under test.
      expect(apiEnvOverrides(addresses).BETTER_AUTH_URL).toBe(baseUrl);
    });

    it('trusts both loopback spellings of the ephemeral origin', () => {
      const origins = apiEnvOverrides(addresses).TRUSTED_ORIGINS.split(',');

      expect(origins).toEqual(expect.arrayContaining(['http://127.0.0.1:41234', 'http://localhost:41234']));
    });

    it('names one server name that is neither loopback nor an IP, for the Host check to admit (#977)', () => {
      const origins = apiEnvOverrides(addresses).TRUSTED_ORIGINS.split(',');

      expect(origins).toContain(`https://${API_CONFIGURED_SERVER_NAME}`);
    });

    it('trusts a wildcard, so a spec can prove an origin is matched as sign-in matches it (#1507)', () => {
      const origins = apiEnvOverrides(addresses).TRUSTED_ORIGINS.split(',');

      expect(origins).toContain(`https://*.preview.${API_CONFIGURED_SERVER_NAME}`);
    });

    it('pins the IP-tier throttle limit above anything the suite can reach', () => {
      // `ThrottlerGuard` keys on handler and source IP, and every request in
      // this app comes from 127.0.0.1 — so each endpoint has its own bucket,
      // and every spec calling that endpoint counts into it. Since #293 the
      // window is a real 60 seconds rather than 60ms, so the app default (20)
      // would reject specs partway through a run on any route the suite
      // exercises more than 20 times; this pin is what keeps it from going red
      // with 429s unrelated to the behavior under test.
      expect(apiEnvOverrides(addresses).THROTTLE_LIMIT).toBe(String(API_THROTTLE_LIMIT));
      expect(API_THROTTLE_LIMIT).toBeGreaterThan(1_000);
      // The window is pinned alongside it: an inherited `.env` value is the one
      // remaining way local and CI runs could disagree about rate limiting.
      expect(apiEnvOverrides(addresses).THROTTLE_TTL_MS).toBe(String(API_THROTTLE_TTL_MS));
    });

    it("arms the origin check whatever a developer's .env says", () => {
      // The cookie-origin refusals over WebSocket (#511) pass only while it is armed.
      expect(apiEnvOverrides(addresses).DISABLE_ORIGIN_CHECK).toBe('false');
    });

    it('emits every override as a string, since process env carries no other type', () => {
      // A numeric value here reaches `spawn`'s env object as a number and is
      // stringified inconsistently across platforms; Joi would then validate
      // something the child never saw.
      for (const value of Object.values(apiEnvOverrides(addresses))) {
        expect(typeof value).toBe('string');
      }
    });

    it('re-derives every value from the port it is given', () => {
      const overrides = apiEnvOverrides({
        baseUrl: 'http://127.0.0.1:55555',
        mediaRoot: MEDIA_ROOT,
        operationalPort: 55556,
        pluginsRoot: PLUGINS_ROOT,
        port: 55555,
      });

      expect(overrides[API_PORT_VAR]).toBe('55555');
      expect(overrides[API_OPERATIONAL_PORT_VAR]).toBe('55556');
      expect(overrides.BETTER_AUTH_URL).toBe('http://127.0.0.1:55555');
      expect(overrides.TRUSTED_ORIGINS).toContain('http://localhost:55555');
    });
  });

  describe('workerEnvOverrides', () => {
    const MEDIA_ROOT = '/tmp/bge-e2e-media-test';

    it('pins the same NODE_ENV the API child runs under', () => {
      // `@bge/env` keys `defaultsFor` maps on it, so the worker resolves
      // `DATA_ENCRYPTION_KEY` to the API's key only under the API's value.
      expect(workerEnvOverrides(MEDIA_ROOT).NODE_ENV).toBe(API_NODE_ENV);
    });

    it('pins MEDIA_LOCAL_DISK_ROOT to the same media root the API child gets (#284)', () => {
      // The worker's upload sweep reads the staging folder under this root
      // (#62), so it must be the folder the API stages into.
      expect(workerEnvOverrides(MEDIA_ROOT).MEDIA_LOCAL_DISK_ROOT).toBe(MEDIA_ROOT);
    });

    it('blanks the migration credential global-setup gives the api, as a server leaves it out of a worker', () => {
      // Inherited, it would make every worker the suite starts warn that it
      // was given a credential it does not use.
      expect(workerEnvOverrides(MEDIA_ROOT)).toHaveProperty('DATABASE_MIGRATION_URL', '');
    });

    it('emits every override as a string, since process env carries no other type', () => {
      for (const value of Object.values(workerEnvOverrides(MEDIA_ROOT))) {
        expect(typeof value).toBe('string');
      }
    });
  });

  describe('fakeProviderEnv', () => {
    const providerUrl = 'http://127.0.0.1:41235';

    it('lists the fake three times, only the second allowing unverified emails (#912, #1016)', () => {
      expect(fakeProviderEnv(providerUrl)).toEqual({
        OIDC_PROVIDERS: 'fake,fake-lenient,fake-signed',
        OIDC_FAKE_DISCOVERY_URL: 'http://127.0.0.1:41235/.well-known/openid-configuration',
        OIDC_FAKE_CLIENT_ID: 'e2e-client',
        OIDC_FAKE_CLIENT_SECRET: 'e2e-secret',
        OIDC_FAKE_DISPLAY_NAME: 'Fake provider',
        OIDC_FAKE_ALLOW_UNVERIFIED_EMAIL: 'false',
        OIDC_FAKE_LENIENT_DISCOVERY_URL: 'http://127.0.0.1:41235/.well-known/openid-configuration',
        OIDC_FAKE_LENIENT_CLIENT_ID: 'e2e-lenient-client',
        OIDC_FAKE_LENIENT_CLIENT_SECRET: 'e2e-lenient-secret',
        OIDC_FAKE_LENIENT_DISPLAY_NAME: 'Lenient fake provider',
        OIDC_FAKE_LENIENT_ALLOW_UNVERIFIED_EMAIL: 'true',
        OIDC_FAKE_SIGNED_DISCOVERY_URL: 'http://127.0.0.1:41235/signed/.well-known/openid-configuration',
        OIDC_FAKE_SIGNED_CLIENT_ID: 'e2e-signed-client',
        OIDC_FAKE_SIGNED_CLIENT_SECRET: 'e2e-signed-secret',
        OIDC_FAKE_SIGNED_DISPLAY_NAME: 'Signed fake provider',
        OIDC_FAKE_SIGNED_ALLOW_UNVERIFIED_EMAIL: 'false',
      });
    });
  });

  describe('schemaFromDatabaseUrl', () => {
    it('returns the ?schema= search param when present', () => {
      expect(schemaFromDatabaseUrl('postgresql://u:p@localhost:5433/bge?schema=e2e')).toBe('e2e');
    });

    it("defaults to Prisma's public schema", () => {
      expect(schemaFromDatabaseUrl('postgresql://u:p@localhost:5433/bge')).toBe('public');
    });
  });

  describe('requireBaseUrl', () => {
    it('returns the base URL published by globalSetup', () => {
      expect(requireBaseUrl({ [E2E_BASE_URL_VAR]: 'http://127.0.0.1:41234' })).toBe('http://127.0.0.1:41234');
    });

    it('fails loudly when globalSetup never ran', () => {
      expect(() => requireBaseUrl({})).toThrow(new RegExp(E2E_BASE_URL_VAR));
      expect(() => requireBaseUrl({ [E2E_BASE_URL_VAR]: '   ' })).toThrow(new RegExp(E2E_BASE_URL_VAR));
    });
  });

  describe('requireOperationalUrl', () => {
    it('returns the operational URL published by globalSetup (#1511)', () => {
      expect(requireOperationalUrl({ [E2E_OPERATIONAL_URL_VAR]: 'http://127.0.0.1:41235' })).toBe(
        'http://127.0.0.1:41235',
      );
    });

    it('fails loudly when globalSetup never published it', () => {
      expect(() => requireOperationalUrl({})).toThrow(new RegExp(E2E_OPERATIONAL_URL_VAR));
      expect(() => requireOperationalUrl({ [E2E_OPERATIONAL_URL_VAR]: '   ' })).toThrow(
        new RegExp(E2E_OPERATIONAL_URL_VAR),
      );
    });
  });

  describe('requireMailpit', () => {
    const endpoint = { smtpHost: 'localhost', smtpPort: 55025, apiUrl: 'http://localhost:55080' };

    it('returns the Mailpit endpoint published by globalSetup (#654)', () => {
      expect(requireMailpit({ [E2E_MAILPIT_VAR]: JSON.stringify(endpoint) })).toEqual(endpoint);
    });

    it('fails loudly when globalSetup never started Mailpit (#654)', () => {
      expect(() => requireMailpit({})).toThrow(new RegExp(E2E_MAILPIT_VAR));
      expect(() => requireMailpit({ [E2E_MAILPIT_VAR]: '  ' })).toThrow(new RegExp(E2E_MAILPIT_VAR));
    });

    it('names the variable when its JSON lacks a field, rather than handing back undefined (#654)', () => {
      const withoutPort = { smtpHost: endpoint.smtpHost, apiUrl: endpoint.apiUrl };

      expect(() => requireMailpit({ [E2E_MAILPIT_VAR]: JSON.stringify(withoutPort) })).toThrow(
        new RegExp(E2E_MAILPIT_VAR),
      );
    });
  });
});
