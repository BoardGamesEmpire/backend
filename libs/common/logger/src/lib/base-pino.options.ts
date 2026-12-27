import type { LoggerOptions, SerializedRequest, TransportTargetOptions } from 'pino';
import { logTap } from './log-tap';

/**
 * Default log level when `NODE_ENV === 'production'` and `LOG_LEVEL`
 * is unset. Quieter than the development default so production logs
 * don't drown in `debug` records, but verbose enough that operational
 * `info`-level lifecycle events remain visible.
 */
const PRODUCTION_DEFAULT_LEVEL = 'info';

/**
 * Default log level outside of production when `LOG_LEVEL` is unset.
 * Verbose by intent — local development benefits from per-handler
 * `debug` records that production volume would make impractical.
 */
const NON_PRODUCTION_DEFAULT_LEVEL = 'debug';

/**
 * The request and response header values censored on every log line (#748).
 * pino-http serializes the full header set onto `req` and `res`, so without
 * these paths a bearer token, a session cookie or an API key reaches the log
 * verbatim. The paths are exact, not wildcards: they name the three request
 * credentials and the response's `set-cookie`, and a header the request did
 * not carry gets no placeholder. `set-cookie` is an array whenever the
 * response sets more than one cookie, and pino censors the whole value.
 */
const CREDENTIAL_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
];

/**
 * The arguments of the Redis command on a logged error, censored on every log
 * line (#876). The driver puts the command it sent on each error reply and
 * aborted command, and pino's `err` serializer copies it, so a session, a
 * cached value or the Redis password would be written with the failure. The
 * command's name stays. A refused transaction carries its commands' errors in
 * `previousErrors`, an `AggregateError` its own in `aggregateErrors`, and any
 * other error may hold one in a field.
 *
 * Paths, not an `err` serializer of our own: pino-http puts its own in place of
 * the logger's, so a request's log lines would miss it.
 */
const REDIS_ARGUMENT_PATHS = [
  'err.command.args',
  'err.*.command.args',
  'err.aggregateErrors[*].command.args',
  'err.previousErrors[*].command.args',
];

/**
 * The part of a stdout stream that decides the log format: whether it is a
 * terminal. `process.stdout` satisfies it, and so does a bare object in a test.
 * Callers read it in the main thread and pass it in, because the pino
 * transport runs in a worker thread whose `process.stdout` is a pipe to the
 * main thread and never reports a terminal (#627).
 */
export type LogDestination = Pick<NodeJS.WriteStream, 'isTTY'>;

/**
 * Resolves the pino log level from the supplied env. Reads
 * `env['LOG_LEVEL']` first; falls back to
 * {@link PRODUCTION_DEFAULT_LEVEL} when `env['NODE_ENV'] === 'production'`
 * and to {@link NON_PRODUCTION_DEFAULT_LEVEL} otherwise.
 *
 * Exported so callers that layer additional transport targets on top
 * of {@link buildBasePinoOptions} (notably `buildOtelPinoOptions` in
 * `@bge/otel`, which appends a `pino-opentelemetry-transport` target)
 * can apply the same level to those targets without duplicating the
 * resolution logic.
 */
export function resolvePinoLevel(env: NodeJS.ProcessEnv): string {
  const isProduction = env['NODE_ENV'] === 'production';
  return env['LOG_LEVEL'] ?? (isProduction ? PRODUCTION_DEFAULT_LEVEL : NON_PRODUCTION_DEFAULT_LEVEL);
}

/**
 * Returns pino options pre-configured with BGE-wide defaults that do
 * NOT depend on OpenTelemetry:
 *
 * - The log level is read from `env['LOG_LEVEL']`, defaulting to
 *   `'info'` in production and `'debug'` otherwise (see
 *   {@link resolvePinoLevel}).
 * - A single stdout transport target is configured, chosen from
 *   `stdout.isTTY` and nothing else (#627). A terminal gets `pino-pretty`,
 *   colorized and single-line, for a developer to read. Anything else (a
 *   container's log driver, a pipe, a file) gets JSON lines written to file
 *   descriptor 1: one record per line, no colour codes, and an error's stack
 *   stays inside its record's `err` field, so a collector can parse it. No
 *   setting overrides the choice.
 * - The request and response credential headers are redacted (see
 *   {@link CREDENTIAL_PATHS}), and so are the arguments of a Redis command on
 *   a logged error (see {@link REDIS_ARGUMENT_PATHS}), so every process role
 *   that builds on these options keeps them out of its log lines.
 * - Each redacted line passes {@link logTap} on its way out, where a process
 *   reads its own log while someone follows it (#876). Each transport target
 *   carries the level itself, so raising the logger's level for that adds
 *   nothing to stdout.
 *
 * Every env-derived value is read from the `env` parameter (default:
 * `process.env`). The function intentionally does not consult
 * `@bge/env` or `process.env` directly — passing a custom `env` object
 * fully controls the produced options, which keeps tests deterministic
 * and matches the parameter contract a caller would reasonably expect.
 *
 * Designed to be either:
 * - Consumed directly by services that have no OTel pipeline (the BGG
 *   and IGDB DataGateways), passed to `bootstrapLogging` and then to
 *   `LoggerModule.forRoot({ pinoHttp: { logger } })`.
 * - Composed by `@bge/otel`'s `buildOtelPinoOptions`, which appends
 *   the OTel trace correlation mixin and the conditional
 *   `pino-opentelemetry-transport` target.
 *
 * The base options already redact credentials; the caller adds only
 * app-specific pino options not derived from env (serializers, custom
 * hooks).
 */
export function buildBasePinoOptions(
  env: NodeJS.ProcessEnv = process.env,
  stdout: LogDestination = process.stdout,
): LoggerOptions {
  const level = resolvePinoLevel(env);
  const isTerminal = stdout.isTTY === true;

  const transportTargets: TransportTargetOptions[] = [
    isTerminal
      ? {
          target: 'pino-pretty',
          level,
          options: {
            colorize: true,
            singleLine: true,
          },
        }
      : {
          target: 'pino/file',
          level,
          options: { destination: 1 },
        },
  ];

  return {
    level,
    redact: { paths: [...CREDENTIAL_PATHS, ...REDIS_ARGUMENT_PATHS] },
    hooks: { streamWrite: (line) => logTap.write(line) },
    transport: {
      targets: transportTargets,
    },
  };
}

/** The character code of `/`. */
const SLASH = 0x2f;

/** Stands in a log line or a trace span for a path segment that is withheld (#1548). */
const WITHHELD_SEGMENT = '[withheld]';

/**
 * Answers the path of `address` with its last segment withheld, when it names a
 * request to one of the routes it was built with, or undefined for any other.
 * `address` is a path or an absolute URL, as `req.url` and a span's attributes
 * hold one. The answer has no origin, query or fragment.
 */
export type LastSegmentWithholder = (address: string) => string | undefined;

/**
 * Answers whether `address`, a path or an absolute URL, is a request to one of
 * the routes it was built with.
 */
export type RouteMatcher = (address: string) => boolean;

/**
 * Options for {@link buildRequestSerializer}.
 */
export interface RequestSerializerOptions {
  /**
   * Route patterns, global prefix included (`/api/things/:thingId/:name`),
   * whose last segment never reaches a log line. See
   * {@link buildLastSegmentWithholder}.
   */
  readonly pathsWithoutLastSegment?: readonly string[];

  /**
   * Request paths or route patterns, global prefix included (`/api/...`),
   * whose query string never reaches a log line. The caller supplies them, so
   * this lib imports no feature lib. See {@link buildRouteMatcher}.
   */
  readonly pathsWithoutQuery: readonly string[];
}

/**
 * A request path as Express matches it to a route: case-insensitively, and
 * ignoring a trailing slash. Two paths that reach the same route compare equal
 * once both are normalized, so a list of paths whose query is withheld, from
 * a log line here or from a trace span in `@bge/otel`, matches any spelling
 * that reaches the route (#935).
 *
 * Every request's path passes through here, so the trailing slashes are
 * trimmed by a scan back from the end. A `/\/+$/` replace retries the slash
 * run from each position in it, which is quadratic in the path's length: a
 * path of slashes ending in another character, at the request line's 16 KB
 * limit, held the event loop for about 90 ms, twice per request (#935).
 */
export function normalizeRequestPath(path: string): string {
  return withoutTrailingSlashes(path).toLowerCase() || '/';
}

function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === SLASH) {
    end -= 1;
  }

  return path.slice(0, end);
}

/**
 * `target` without an absolute URL's scheme and host, and without trailing
 * slashes.
 */
function pathWithoutOrigin(target: string): string {
  const scheme = target.startsWith('/') ? -1 : target.indexOf('://');
  if (scheme === -1) {
    return withoutTrailingSlashes(target);
  }

  const path = target.indexOf('/', scheme + '://'.length);

  return path === -1 ? '' : withoutTrailingSlashes(target.slice(path));
}

/**
 * The paths Express may route `address` by, with no query or fragment. Express
 * reads a backslash as a slash in an absolute URL, or in a path holding `#` or
 * whitespace, and keeps it as part of its segment in any other, so an address
 * holding one has both readings. Dot segments stay, since Express routes them
 * as they are sent.
 */
function routedPaths(address: string): readonly string[] {
  const target = address.split(/[?#]/, 1)[0] ?? '';
  const readings = target.includes('\\') ? [target, target.replaceAll('\\', '/')] : [target];

  return readings.map(pathWithoutOrigin);
}

/**
 * Builds the matcher for a list of request paths and route patterns
 * (`/api/things/:thingId/parts`). It matches as {@link buildLastSegmentWithholder}
 * does, and ignores the query and the fragment.
 */
export function buildRouteMatcher(patterns: readonly string[]): RouteMatcher {
  const routes = patterns.map(segmentsOf);

  return (address) =>
    routedPaths(address).some((reading) => {
      const segments = segmentsOf(reading);

      return routes.some((route) => reaches(route, segments));
    });
}

/**
 * Builds the matcher for routes whose last segment holds what may be neither
 * logged nor traced, the emoji a reaction's route ends in (#1548). A segment of
 * a pattern that starts with `:` matches any segment that isn't empty, so a
 * segment that is no valid percent-encoding is withheld too. The others match
 * as Express matches them: in any letter case, and only as they are written,
 * not percent-encoded. A route named by its own pattern, as a span's
 * `http.route` names it, holds nothing of a request and is left alone.
 *
 * Where it can't tell whether Express would route an address, it withholds. A
 * request with repeated trailing slashes, or a backslash for the last slash,
 * may reach no route and is withheld all the same: what the segment holds is
 * the same text, and an address that was matched too narrowly would log it.
 *
 * Every request's path passes through here, so it is split and compared
 * segment by segment, at a cost linear in its length (see
 * {@link normalizeRequestPath}).
 */
export function buildLastSegmentWithholder(patterns: readonly string[]): LastSegmentWithholder {
  const routes = patterns.map(segmentsOf);

  return (address) => {
    if (routes.length === 0) {
      return undefined;
    }

    const path = routedPaths(address).find((reading) => {
      const segments = segmentsOf(reading);

      return routes.some((route) => route.at(-1) !== segments.at(-1) && reaches(route, segments));
    });

    return path === undefined ? undefined : `${path.slice(0, path.lastIndexOf('/') + 1)}${WITHHELD_SEGMENT}`;
  };
}

/** A path's segments, or a pattern's, as {@link reaches} compares them. */
function segmentsOf(path: string): readonly string[] {
  return normalizeRequestPath(path).split('/');
}

/** Whether a path's `segments` are a request to `route`. */
function reaches(route: readonly string[], segments: readonly string[]): boolean {
  return (
    route.length === segments.length &&
    route.every((part, at) => (part.startsWith(':') ? segments[at] !== '' : part === segments[at]))
  );
}

/**
 * Returns a pino-http `req` serializer that keeps parts of a request's address
 * out of the logs. pino-http logs `req.url` as the original URL, query string
 * included, and `req.query` and `req.params` hold the same text decoded.
 *
 * - A request to one of `pathsWithoutQuery` is logged by its path, with no
 *   `query`: a route whose query carries an identifier the user can later
 *   delete (the Steam sign-in answer carries the SteamID, and unlinking deletes
 *   it) keeps it out this way (#935).
 * - A request to a route in `pathsWithoutLastSegment` is logged by its path
 *   with the last segment withheld, and with no `query` or `params`, which
 *   would repeat it (#1548).
 *
 * Every other request is logged unchanged.
 */
export function buildRequestSerializer({
  pathsWithoutLastSegment = [],
  pathsWithoutQuery,
}: RequestSerializerOptions): (req: SerializedRequest) => SerializedRequest {
  const withholdsQuery = buildRouteMatcher(pathsWithoutQuery);
  const withholdLastSegment = buildLastSegmentWithholder(pathsWithoutLastSegment);

  return (req) => {
    if (typeof req.url !== 'string') {
      return req;
    }

    const withheld = withholdLastSegment(req.url);
    if (withheld !== undefined) {
      req.url = withheld;
      Reflect.deleteProperty(req, 'params');
      Reflect.deleteProperty(req, 'query');
      return req;
    }

    if (!withholdsQuery(req.url)) {
      return req;
    }

    // Node passes an absolute-form request target (`GET http://host/path`)
    // through as `req.url`, so the scheme and host go as well.
    const [target = req.url] = req.url.split('?', 1);
    req.url = URL.canParse(target) ? new URL(target).pathname : target;
    Reflect.deleteProperty(req, 'query');
    return req;
  };
}
