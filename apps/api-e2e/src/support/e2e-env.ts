/**
 * Pure environment-resolution logic for the e2e harness (#255). Everything
 * here is side-effect free so it can be unit-tested without Docker; the
 * side-effectful application of these decisions lives in `global-setup.ts`.
 *
 * `.env` is gitignored and developer-owned (copied from `.env.example` and
 * locally modified), so the harness NEVER writes to it. Instead,
 * `global-setup` assigns the ephemeral connection details to `process.env`
 * before Jest spawns its workers — `@nestjs/config` and dotenv both treat
 * pre-existing process env as authoritative over `.env` values, so the
 * overrides below win without touching the file.
 */

/** Escape hatch: point the suite at an existing Postgres instead of a container. */
export const E2E_DATABASE_URL_VAR = 'BGE_E2E_DATABASE_URL';

/**
 * Where another container reaches the harness's Postgres, as `host:port`: the
 * connection pooler the bootstrap spec starts (#596), for which the host in
 * `DATABASE_URL` is its own container. `global-setup` sets it for the Postgres
 * container it starts; with {@link E2E_DATABASE_URL_VAR}, set it by hand.
 */
export const E2E_DATABASE_CONTAINER_ADDRESS_VAR = 'BGE_E2E_DATABASE_CONTAINER_ADDRESS';

/** Escape hatch: point the suite at an existing Redis instead of a container. */
export const E2E_REDIS_URL_VAR = 'BGE_E2E_REDIS_URL';

/** Names the Redis-compatible server a run starts (#462): one of the names in `redis-server.ts`. */
export const E2E_REDIS_SERVER_VAR = 'BGE_E2E_REDIS_SERVER';

/**
 * Whether the harness provisioned the Redis server itself. Published by
 * `global-setup` for BOTH provisioning modes (see
 * {@link redisOwnershipOverride}) — never merely left alone — because
 * destructive helpers (the throttle sweep, `isolateQueue`, `useWorker`) gate
 * on it.
 */
export const E2E_OWNS_REDIS_VAR = 'BGE_E2E_OWNS_REDIS';

/**
 * Explicit opt-in acknowledging that the external Redis named by
 * {@link E2E_REDIS_URL_VAR} is disposable: its rate-limit buckets may be
 * swept, its queues obliterated, and a worker attached to them.
 */
export const E2E_REDIS_FLUSH_OK_VAR = 'BGE_E2E_REDIS_FLUSH_OK';

/**
 * Where the harness-launched API is listening. Assigned by `global-setup`
 * after the server process passes its readiness probe; specs read it back
 * through {@link requireBaseUrl}. The suite is black-box: everything a spec
 * asserts about application behavior travels over this URL.
 */
export const E2E_BASE_URL_VAR = 'BGE_E2E_BASE_URL';

/**
 * Where the same API answers its operational routes (#1511): `/health`,
 * `/metrics` and the API document, on a second port the public one refuses
 * them on. Assigned by `global-setup` beside {@link E2E_BASE_URL_VAR}; specs
 * read it back through {@link requireOperationalUrl}.
 */
export const E2E_OPERATIONAL_URL_VAR = 'BGE_E2E_OPERATIONAL_URL';

/**
 * The variable the API's `system` config reads its listen port from (see
 * `apps/api/src/app/configuration/system.config.ts`). Named here rather than
 * inlined because getting it wrong is invisible: the server boots happily on
 * its 33333 default and the readiness probe just times out.
 */
export const API_PORT_VAR = 'PORT';

/**
 * The variable the API's `operational` config reads its second port from
 * (#1511). Pinned like {@link API_PORT_VAR}: left to its 33334 default, two
 * runs on one machine would collide, and a developer's own server would too.
 */
export const API_OPERATIONAL_PORT_VAR = 'OPERATIONAL_PORT';

/** The CIDR ranges the API's `operational` config admits to the second port (#1511). */
export const API_OPERATIONAL_SOURCES_VAR = 'OPERATIONAL_SOURCES';

/** Loopback alone, where every request in the suite comes from; see {@link apiEnvOverrides}. */
export const LOOPBACK_OPERATIONAL_SOURCES = '127.0.0.0/8,::1/128';

/** The URLs the full health report pings, as `name|url` pairs (`health.config.ts`). */
export const API_HEALTH_CHECK_URLS_VAR = 'HTTP_HEALTH_CHECK_URLS';

/** A set value that the config reads as no URLs; see {@link apiEnvOverrides}. */
export const NO_HEALTH_CHECK_URLS = ',';

/**
 * The directory the harness gives the API as its plugins root (#1094), made
 * fresh by `global-setup` for each run. Specs read it back to see where an
 * installed or posted plugin artifact landed on disk.
 */
export const E2E_PLUGINS_ROOT_VAR = 'BGE_E2E_PLUGINS_ROOT';

/**
 * The directory the harness gives the API and the worker as their media root
 * (#284), made fresh by `global-setup` for each run. Without it both fall back
 * to the shared `/tmp` default, where one run's stored media and staged
 * uploads (#62) outlive it and another run reads them.
 */
export const E2E_MEDIA_ROOT_VAR = 'BGE_E2E_MEDIA_ROOT';

export const POSTGRES_IMAGE = 'postgres:17-alpine';

/**
 * The SMTP server outgoing mail reaches in the suite (#654). Mailpit keeps
 * every message it accepts and serves them over an HTTP API, so a spec reads
 * the mail the worker sent.
 */
export const MAILPIT_IMAGE = 'axllent/mailpit:v1.33.0';

/**
 * Where the Mailpit container `global-setup` starts is listening, as the JSON
 * of a {@link MailpitEndpoint}. Specs read it back through
 * {@link requireMailpit}. Neither child gets it: the API and the worker learn
 * the SMTP server only from the mail settings on the settings row, which a
 * spec writes.
 */
export const E2E_MAILPIT_VAR = 'BGE_E2E_MAILPIT';

/** Mailpit's two ports, as this machine reaches them. */
export interface MailpitEndpoint {
  /** The base URL of its HTTP API, such as `http://localhost:55001`. */
  readonly apiUrl: string;

  /** The host and port of its SMTP server: what the mail settings name. */
  readonly smtpHost: string;

  readonly smtpPort: number;
}

/**
 * The `NODE_ENV` the API child runs under: the value CI and Jest's CLI set.
 * Pinned by the harness rather than inherited, because a developer's shell
 * may hold anything at all, and a value outside the environments `@bge/env`
 * knows fails ConfigModule validation, so the API exits during boot: visible
 * only as a readiness timeout unless you read the child's log.
 *
 * `test` (not `development`) is the correct member: the per-environment
 * defaults, such as `DATA_ENCRYPTION_KEY`'s, are keyed on it, and it keeps
 * `env.isDevelopment` false so the suite does not silently exercise
 * development-only branches.
 *
 * The worker child runs under the same value (see {@link workerEnvOverrides}).
 */
export const API_NODE_ENV = 'test';

/**
 * The IP-tier throttle limit the API child runs under. Pinned high rather than
 * inherited, because `ThrottlerGuard` keys on handler AND source IP, and every
 * request the suite makes originates from `127.0.0.1`. So the buckets are
 * per endpoint rather than one for the whole suite — but within an endpoint,
 * every spec that calls it is the same client, and specs accumulate against
 * the busiest routes across the entire run.
 *
 * This is load-bearing as of #293. The window used to be 60ms — `throttle.ttl`
 * defaulted to `60` while `@nestjs/throttler` reads `ttl` in MILLISECONDS — so
 * the 20-request ceiling was unreachable and the pin was precautionary. The
 * window is now a real 60 seconds (`THROTTLE_TTL_MS`), and an unpinned suite
 * would fail partway through a run with `429`s that look like nothing to do
 * with the behavior under test.
 *
 * So this override exists to decouple the suite from a production default,
 * exactly as `NODE_ENV` and the Redis prefixes do — not to disable rate
 * limiting as a feature. A spec that wants to assert throttling must set its own
 * limit for the route it is testing; it cannot rely on the app default being
 * whatever `.env` happens to say.
 *
 * One gap this does NOT cover: a route carrying its own `@Throttle({ default })`
 * REPLACES the app-wide IP tier, so this pin does not raise its ceiling. Feedback
 * submission is the only such route today, at 100/IP/hour — a real hour since
 * #293. A feedback suite (#262) issuing more than 100 submissions from
 * `127.0.0.1` will see `429`s regardless of the value below, and must set its
 * own route-level limit.
 */
export const API_THROTTLE_LIMIT = 1_000_000;

/**
 * The IP-tier window the API child runs under, pinned for the same reason as
 * the limit beside it. A developer's `.env` is read at `NODE_ENV=test`, so
 * an unpinned window is the one throttle knob that could differ between a local
 * run and CI — and #293 is the standing proof that a wrong window is silent.
 */
export const API_THROTTLE_TTL_MS = 60_000;

/**
 * A name only `TRUSTED_ORIGINS` gives the API child. Loopback names and IP
 * literals pass the Host check without reading configuration, so this is how a
 * spec reaches the configured names on a running server (#977).
 */
export const API_CONFIGURED_SERVER_NAME = 'bge-e2e.test';

/** Where the harness is about to launch the API child; see {@link apiEnvOverrides}. */
export interface ApiLaunchAddresses {
  /** The public origin, `http://127.0.0.1:<port>`. */
  readonly baseUrl: string;

  /** The directory the harness made for the media root (#284). */
  readonly mediaRoot: string;

  /** The second port, for the operational routes (#1511). */
  readonly operationalPort: number;

  /** The directory the harness made for the API's plugins (#1094). */
  readonly pluginsRoot: string;

  /** The public port. */
  readonly port: number;
}

/**
 * Environment the API child gets on top of the inherited process env, given
 * the ephemeral origin it is about to bind.
 *
 * Everything here is pinned for the same reason: the harness owns the child's
 * boot contract, and anything left to inheritance is a value that differs
 * between a developer's machine, a developer's `.env`, and CI — which is
 * exactly the class of difference that turns a green local run into a red
 * pipeline.
 *
 * `BETTER_AUTH_URL` and `TRUSTED_ORIGINS` matter beyond boot: `.env.example`
 * hard-codes them to port 33333 while the harness binds an ephemeral port, so
 * an inherited value leaves BetterAuth issuing absolute URLs for a server that
 * is not the one under test.
 *
 * `TRUSTED_ORIGINS` is overridden for a narrower reason. `.env.example` ships
 * both spellings of this machine, `http://localhost:{PORT}` and
 * `http://127.0.0.1:{PORT}`, and `authFactory` expands `{PORT}` itself (from
 * `system.port`), so the template's value would resolve. A developer's `.env`
 * may list only one, though, and the harness serves on `127.0.0.1`: an
 * `Origin: http://127.0.0.1:<port>` does not match a trusted
 * `http://localhost:<port>`. Both spellings are pinned so a spec may address
 * the server either way. It also names `API_CONFIGURED_SERVER_NAME`, and a
 * wildcard below it. The Host check reads these entries as well, so the server
 * answers at any name the wildcard matches (#1507).
 *
 * `DISABLE_ORIGIN_CHECK` is pinned off, as CI and `.env.example` have it. A
 * developer's `.env` may turn it on, and then every cookie is accepted from
 * any origin: the WebSocket specs that prove a cookie from an untrusted or
 * missing origin is refused (#511) would fail on that machine alone.
 *
 * `PLUGINS_ROOT` is the harness's own directory, not the `./data/plugins` the
 * server would default to inside the checkout: the install ingress writes there
 * (#1094), and a run must neither leave plugin artifacts in the working tree
 * nor read ones an earlier run left.
 *
 * `MEDIA_LOCAL_DISK_ROOT` is the harness's own directory, not the shared `/tmp`
 * the `test` environment defaults to: uploads stage under it (#62) and media
 * is stored in it, so a run must neither leave files in `/tmp` nor read ones an
 * earlier run left (#284). The worker child gets the same root.
 *
 * `OPERATIONAL_PORT` is a second free port, which the operational routes
 * answer on (#1511). `OPERATIONAL_SOURCES` is pinned to loopback, where every
 * request in the suite comes from: naming any range replaces the default list,
 * so a developer's `.env` that lists only their LAN would have every
 * operational request refused with 403.
 *
 * `HTTP_HEALTH_CHECK_URLS` names no URL, so the full health report pings
 * nothing: the suite must never reach a third party, and a ping's blip would
 * turn it red (#1511). It is `','` and not `''`, because `@bge/env` reads an
 * empty value as unset, and any default or a developer's `.env` would fill it.
 * The config splits on commas and drops empty entries, so `','` is the empty
 * list.
 */
export function apiEnvOverrides({
  baseUrl,
  mediaRoot,
  operationalPort,
  pluginsRoot,
  port,
}: ApiLaunchAddresses): Record<string, string> {
  const trustedOrigins = [
    baseUrl,
    baseUrl.replace('127.0.0.1', 'localhost'),
    `https://${API_CONFIGURED_SERVER_NAME}`,
    `https://*.preview.${API_CONFIGURED_SERVER_NAME}`,
  ];

  return {
    [API_PORT_VAR]: String(port),
    [API_OPERATIONAL_PORT_VAR]: String(operationalPort),
    [API_OPERATIONAL_SOURCES_VAR]: LOOPBACK_OPERATIONAL_SOURCES,
    [API_HEALTH_CHECK_URLS_VAR]: NO_HEALTH_CHECK_URLS,
    NODE_ENV: API_NODE_ENV,
    BETTER_AUTH_URL: baseUrl,
    TRUSTED_ORIGINS: trustedOrigins.join(','),
    THROTTLE_LIMIT: String(API_THROTTLE_LIMIT),
    THROTTLE_TTL_MS: String(API_THROTTLE_TTL_MS),
    DISABLE_ORIGIN_CHECK: 'false',
    PLUGINS_ROOT: pluginsRoot,
    MEDIA_LOCAL_DISK_ROOT: mediaRoot,
  };
}

/**
 * Environment the worker child (`useWorker`) gets on top of the inherited
 * process env. Like the API's, these are values the harness owns rather than
 * inherits; unlike the API's, there is no port, origin or throttle to pin,
 * because the worker serves nothing.
 *
 * `NODE_ENV` is the API's value: `@bge/env` keys its defaults on it. The
 * worker's schema, like the API's, refuses a value outside the environments
 * `@bge/env` knows.
 *
 * Everything else, `DATA_ENCRYPTION_KEY` included, resolves as it does for the
 * API: the same inherited environment, the same `.env` at the workspace root,
 * and the same `test` defaults. That is what keeps the two on one key, which
 * matters because the worker decrypts what the API encrypted (webhook signing
 * secrets).
 *
 * `MEDIA_LOCAL_DISK_ROOT` is the harness's media root, the API child's own
 * (#284): the worker's upload sweep (#62) reads the staging folder under it, so
 * it must be the folder the API stages into.
 *
 * `DATABASE_MIGRATION_URL` is blanked: `global-setup` sets it for the API, and
 * a server gives it to the API alone, so a worker that inherited it would warn
 * on every start. Empty counts as unset. Nest's variable expansion still fills
 * it from a `.env` that sets one, and that worker then warns, rightly.
 */
export function workerEnvOverrides(mediaRoot: string): Record<string, string> {
  return {
    NODE_ENV: API_NODE_ENV,
    MEDIA_LOCAL_DISK_ROOT: mediaRoot,
    DATABASE_MIGRATION_URL: '',
  };
}

/**
 * Where the fake sign-in provider `global-setup` starts is listening, so a
 * spec can read back what the API asked it for (#912).
 */
export const E2E_FAKE_PROVIDER_URL_VAR = 'BGE_E2E_FAKE_PROVIDER_URL';

/** The id the API knows the fake sign-in provider by: its callback is `/api/auth/callback/fake`. */
export const FAKE_PROVIDER_ID = 'fake';

/**
 * The same fake listed a second time, with `ALLOW_UNVERIFIED_EMAIL` on, so a
 * spec can sign up through a provider that doesn't vouch for the email (#912).
 */
export const LENIENT_FAKE_PROVIDER_ID = 'fake-lenient';

/**
 * The same fake listed a third time, through a discovery document that
 * publishes a JWKS, so its token response carries an ID token signed with it
 * and better-auth verifies that token (#1016). The plain fake publishes none
 * and has its claims read from `/userinfo`. Its `ALLOW_UNVERIFIED_EMAIL` is
 * off, like the strict one's.
 */
export const SIGNED_FAKE_PROVIDER_ID = 'fake-signed';

/**
 * The sign-in provider variables the API child boots with: the fake, three
 * times (#912, #1016). The API reads its providers once, at boot, so all are
 * listed for every spec, and discovery shows them to all of them.
 * `OIDC_PROVIDERS` is pinned like everything in {@link apiEnvOverrides}: a
 * developer's `.env` may list real providers, which a spec must never reach.
 * The strict fakes' `ALLOW_UNVERIFIED_EMAIL` is pinned off for the same
 * reason: inherited as `true`, the refusal specs would sign up instead.
 * `false`, not empty, since an empty value is unset and the `.env` would fill
 * it again.
 */
export function fakeProviderEnv(providerUrl: string): Record<string, string> {
  const discoveryUrl = `${providerUrl}/.well-known/openid-configuration`;

  return {
    OIDC_PROVIDERS: `${FAKE_PROVIDER_ID},${LENIENT_FAKE_PROVIDER_ID},${SIGNED_FAKE_PROVIDER_ID}`,
    OIDC_FAKE_DISCOVERY_URL: discoveryUrl,
    OIDC_FAKE_CLIENT_ID: 'e2e-client',
    OIDC_FAKE_CLIENT_SECRET: 'e2e-secret',
    OIDC_FAKE_DISPLAY_NAME: 'Fake provider',
    OIDC_FAKE_ALLOW_UNVERIFIED_EMAIL: 'false',
    OIDC_FAKE_LENIENT_DISCOVERY_URL: discoveryUrl,
    OIDC_FAKE_LENIENT_CLIENT_ID: 'e2e-lenient-client',
    OIDC_FAKE_LENIENT_CLIENT_SECRET: 'e2e-lenient-secret',
    OIDC_FAKE_LENIENT_DISPLAY_NAME: 'Lenient fake provider',
    OIDC_FAKE_LENIENT_ALLOW_UNVERIFIED_EMAIL: 'true',
    OIDC_FAKE_SIGNED_DISCOVERY_URL: `${providerUrl}/signed/.well-known/openid-configuration`,
    OIDC_FAKE_SIGNED_CLIENT_ID: 'e2e-signed-client',
    OIDC_FAKE_SIGNED_CLIENT_SECRET: 'e2e-signed-secret',
    OIDC_FAKE_SIGNED_DISPLAY_NAME: 'Signed fake provider',
    OIDC_FAKE_SIGNED_ALLOW_UNVERIFIED_EMAIL: 'false',
  };
}

/**
 * The three logical Redis connections the API configures via
 * `makeRedisConfig` (see `apps/api/src/app/configuration`). The harness
 * points all three at the same ephemeral server; the per-connection
 * database indices from the config defaults keep them logically separate.
 */
export const REDIS_ENV_PREFIXES = ['REDIS_', 'REDIS_WEBSOCKET_', 'REDIS_BULLMQ_'] as const;
export type RedisEnvPrefix = (typeof REDIS_ENV_PREFIXES)[number];

/**
 * The logical database index each connection uses, mirroring the `database`
 * option each config passes to `makeRedisConfig` (redis.config.ts: 0,
 * redis-sockets.config.ts: 1, redis-queue.config.ts: 2). Pinned in the
 * overrides so a developer's `.env` (e.g. `REDIS_BULLMQ_DATABASE=5`) cannot
 * send the API to one logical database while the test-side queue helpers
 * inspect another.
 */
export const REDIS_ENV_DATABASES: Readonly<Record<RedisEnvPrefix, number>> = {
  REDIS_: 0,
  REDIS_WEBSOCKET_: 1,
  REDIS_BULLMQ_: 2,
};

export interface ContainerProvisioning {
  readonly mode: 'container';
}

export interface ExternalProvisioning {
  readonly mode: 'external';
  readonly url: string;
}

export type Provisioning = ContainerProvisioning | ExternalProvisioning;

export interface ProvisioningDecision {
  readonly database: Provisioning;
  readonly redis: Provisioning;
}

/**
 * Decides, from an environment snapshot, whether each dependency comes from
 * a testcontainer (the default) or an externally supplied endpoint (the
 * escape hatch). External endpoints are treated as DISPOSABLE: migrations,
 * seeds, and the truncate sweep all run against them, and the bootstrap spec
 * creates and drops a sibling database in the same cluster (CREATEDB).
 *
 * Naming a Redis-compatible server (`BGE_E2E_REDIS_SERVER`) beside an external
 * Redis is refused (#462): the harness starts the named one only as a
 * container, so the run would report it while testing whatever the URL points
 * at.
 */
export function decideProvisioning(env: Readonly<Record<string, string | undefined>>): ProvisioningDecision {
  const databaseUrl = env[E2E_DATABASE_URL_VAR]?.trim();
  const redisUrl = env[E2E_REDIS_URL_VAR]?.trim();

  if (redisUrl && env[E2E_REDIS_SERVER_VAR]?.trim()) {
    throw new Error(
      `${E2E_REDIS_SERVER_VAR} and ${E2E_REDIS_URL_VAR} are both set. ${E2E_REDIS_SERVER_VAR} names the ` +
        `Redis-compatible server the harness starts, and ${E2E_REDIS_URL_VAR} skips starting one; unset one of them.`,
    );
  }

  return {
    database: databaseUrl ? { mode: 'external', url: databaseUrl } : { mode: 'container' },
    redis: redisUrl ? { mode: 'external', url: redisUrl } : { mode: 'container' },
  };
}

export interface RedisEndpoint {
  readonly host: string;
  readonly password: string;
  readonly port: number;
  readonly tls: boolean;
  readonly username: string;
}

/**
 * Percent-decodes one userinfo component. WHATWG `URL` does NOT decode
 * `username`/`password` — it hands them back still encoded — so decoding
 * here is required: a password containing `@` must be written `%40` (an
 * unescaped `@` would terminate the userinfo), and forwarding the literal
 * `%40` to Redis would fail AUTH.
 *
 * A lone `%` that is not a valid escape makes `decodeURIComponent` throw
 * `URI malformed`, which names neither the variable nor the fix; this
 * rethrows something actionable.
 */
function decodeUserInfo(raw: string, component: 'username' | 'password'): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new Error(
      `${E2E_REDIS_URL_VAR} has a malformed percent-escape in its ${component}. ` +
        `Userinfo is percent-encoded: write a literal '%' as '%25' (and '@' as '%40').`,
    );
  }
}

/**
 * Parses a `redis://` or `rediss://` URL into the pieces `makeRedisConfig`
 * consumes via environment variables. Throws on any other protocol —
 * a silently misread URL would send the suite at the wrong server.
 */
export function parseRedisUrl(raw: string): RedisEndpoint {
  const url = new URL(raw);

  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new Error(`${E2E_REDIS_URL_VAR} must be a redis:// or rediss:// URL; received protocol '${url.protocol}'`);
  }

  if (url.pathname !== '' && url.pathname !== '/') {
    // A database index in the URL is ambiguous here: the harness drives
    // THREE logical databases (REDIS_ENV_DATABASES), so honoring a single
    // index would silently collapse them onto one.
    throw new Error(
      `${E2E_REDIS_URL_VAR} must not carry a database index ('${url.pathname}') — ` +
        `the harness assigns per-connection databases itself (see REDIS_ENV_DATABASES).`,
    );
  }

  return {
    host: url.hostname,
    port: url.port === '' ? 6379 : Number(url.port),
    username: decodeUserInfo(url.username, 'username'),
    password: decodeUserInfo(url.password, 'password'),
    tls: url.protocol === 'rediss:',
  };
}

/**
 * Builds the full set of Redis environment overrides for one endpoint,
 * covering every prefix in {@link REDIS_ENV_PREFIXES}. Host, port,
 * credentials, and the TLS flag are all overridden so a developer's `.env`
 * (which may point at a passworded or TLS-enabled dev server) can never
 * leak into the ephemeral connection. `makeRedisConfig` maps an empty
 * password to "send no AUTH", which matches a fresh container.
 */
export function redisEnvOverrides(endpoint: RedisEndpoint): Record<string, string> {
  const overrides: Record<string, string> = {};

  for (const prefix of REDIS_ENV_PREFIXES) {
    overrides[`${prefix}HOST`] = endpoint.host;
    overrides[`${prefix}PORT`] = String(endpoint.port);
    overrides[`${prefix}DATABASE`] = String(REDIS_ENV_DATABASES[prefix]);
    overrides[`${prefix}USERNAME`] = endpoint.username;
    overrides[`${prefix}PASSWORD`] = endpoint.password;
    overrides[`${prefix}TLS_ENABLED`] = endpoint.tls ? 'true' : 'false';
  }

  return overrides;
}

/**
 * Records whether the harness provisioned Redis itself, as the env var the
 * destructive helpers gate on. Returns the flag for BOTH modes — the
 * external path must publish `'false'` rather than leaving the variable
 * alone, because an inherited value (exported in a shell, left in `.env`,
 * or set by an earlier container-mode run in the same process) would
 * otherwise still read as `'true'` and authorize those helpers against a Redis
 * the harness does not own. The harness is the only writer; whatever was
 * in the environment before is not evidence of anything.
 */
export function redisOwnershipOverride(mode: Provisioning['mode']): Record<string, string> {
  return { [E2E_OWNS_REDIS_VAR]: mode === 'container' ? 'true' : 'false' };
}

/** The launched API's base URL, or a loud failure if globalSetup never ran. */
export function requireBaseUrl(env: Readonly<Record<string, string | undefined>>): string {
  return requireLaunchedUrl(env, E2E_BASE_URL_VAR);
}

/** The launched API's operational URL (#1511), or a loud failure if globalSetup never published it. */
export function requireOperationalUrl(env: Readonly<Record<string, string | undefined>>): string {
  return requireLaunchedUrl(env, E2E_OPERATIONAL_URL_VAR);
}

/** A URL `global-setup` publishes once the API passes its readiness probe, or a loud failure. */
function requireLaunchedUrl(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const url = env[name]?.trim();

  if (!url) {
    throw new Error(`${name} is not set — did the e2e globalSetup run (and pass its readiness probe)?`);
  }

  return url;
}

/** The Mailpit endpoint `global-setup` published, or a loud failure if it never did. */
export function requireMailpit(env: Readonly<Record<string, string | undefined>>): MailpitEndpoint {
  const raw = env[E2E_MAILPIT_VAR]?.trim();

  if (!raw) {
    throw new Error(`${E2E_MAILPIT_VAR} is not set — did the e2e globalSetup run and start Mailpit?`);
  }

  const parsed: unknown = JSON.parse(raw);
  const { smtpHost, smtpPort, apiUrl } = (parsed ?? {}) as Partial<Record<keyof MailpitEndpoint, unknown>>;

  if (typeof smtpHost !== 'string' || typeof smtpPort !== 'number' || typeof apiUrl !== 'string') {
    throw new Error(`${E2E_MAILPIT_VAR} must be the JSON of { smtpHost, smtpPort, apiUrl }; received ${raw}`);
  }

  return { smtpHost, smtpPort, apiUrl };
}

/**
 * The schema a `DATABASE_URL` targets: its `?schema=` search param, or
 * Prisma's `public` default. The truncate sweep scopes its `pg_tables`
 * discovery to exactly this schema — the escape-hatch database may host
 * other schemas that are none of the harness's business.
 */
export function schemaFromDatabaseUrl(databaseUrl: string): string {
  return new URL(databaseUrl).searchParams.get('schema') ?? 'public';
}
