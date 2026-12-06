import type { PoolConfig } from 'pg';

/**
 * The time zone every pool's database session runs in. `@prisma/adapter-pg` writes a
 * timestamp's UTC wall-clock with no offset and relabels the offsets it reads
 * back as `+00:00` (`formatDateTime`, `normalize_timestamptz`), so it is only
 * correct on a UTC database session. Without a pin the database session takes
 * the server's zone, and a non-UTC server shifts every stored and read time
 * (#1442; upstream prisma/orm#29481).
 */
export const DATABASE_SESSION_TIME_ZONE = 'UTC';

/**
 * How long a pool waits for a connection before it gives up. A new connection
 * the server accepts but never answers fails once this passes, where it would
 * otherwise hang the request with no end. pg-pool applies the same limit to a
 * request waiting for a free connection when every one is held, so a request
 * queued this long fails too. Both errors count as a database outage and
 * answer 503 `DATABASE_UNAVAILABLE` (#447).
 */
export const DATABASE_CONNECT_TIMEOUT_MS = 10_000;

/**
 * The `pg` pool config for a database URL, with its database session pinned to
 * {@link DATABASE_SESSION_TIME_ZONE} and a connect bounded by
 * {@link DATABASE_CONNECT_TIMEOUT_MS}. Build every pool with it (#1442, #447).
 *
 * The pin travels as a startup option (`-c TimeZone=UTC`), so a pooler that
 * applies startup options per client (PgBouncer 1.20 and later) honours it.
 * node-postgres lets a value parsed from the connection string override one
 * passed in code, so a URL that carries its own `options` would replace ours.
 * That `options` is moved out of the URL and put ahead of the pin instead:
 * Postgres takes the last `-c` for a setting, so the pin wins. `PGOPTIONS` is
 * carried the same way, read from `processEnv`, because passing `options` stops
 * node-postgres reading it. `TZ` is never consulted. The URL's `options` is
 * chosen as node-postgres chooses it: the last one when the param repeats, and
 * an empty one falls through to `PGOPTIONS`.
 *
 * A URL without `options` comes back unchanged; otherwise only `options` (every
 * occurrence, even an empty one) is removed from it, and every other param
 * keeps its exact text. Re-encoding them would change what node-postgres
 * reads: when the string holds a raw space it runs `encodeURI` over the whole
 * string, so a `host=%2Fvar%2Frun%2Fpostgresql` written back by
 * `URLSearchParams` stops being a socket path. Only the query is parsed,
 * so every connection string node-postgres accepts works, the socket form
 * (`postgres://u:p@/db?host=/var/run/postgresql`) included, which `new URL`
 * refuses. Nothing here throws, so no error carries the string, and its
 * password, into a log (#1442).
 */
export function databasePoolConfig(connectionString: string, processEnv: NodeJS.ProcessEnv = process.env): PoolConfig {
  const { fragment, head, query } = splitAtQuery(connectionString);
  const params = new URLSearchParams(query);
  const hasUrlOptions = params.has('options');
  const inherited = params.getAll('options').at(-1) || processEnv['PGOPTIONS'] || '';

  return {
    connectionString: hasUrlOptions ? joinAtQuery(head, withoutOptions(query), fragment) : connectionString,
    options: `${inherited} -c TimeZone=${DATABASE_SESSION_TIME_ZONE}`.trim(),
    connectionTimeoutMillis: DATABASE_CONNECT_TIMEOUT_MS,
  };
}

/**
 * The query params of a connection string, for every form node-postgres
 * accepts. `new URL` refuses the socket form
 * (`postgres://u:p@/db?host=/var/run/postgresql`), and its error carries the
 * whole string, password included, into the crash output (#1442).
 */
export function connectionStringParams(connectionString: string): URLSearchParams {
  return new URLSearchParams(splitAtQuery(connectionString).query);
}

/** A connection string cut around its query. */
interface ConnectionStringParts {
  /** The `#` and what follows it, or empty. */
  fragment: string;

  /** Everything before the `?`, or the whole string before any `#` when there is no query. */
  head: string;

  /** The text between the `?` and any `#`, without either. */
  query: string;
}

/**
 * Cuts a connection string at its query: the text after the first `?` that
 * comes before any `#`, where the WHATWG URL parser node-postgres uses would
 * cut it. Only the cut is made, so no host is needed and nothing throws.
 */
function splitAtQuery(connectionString: string): ConnectionStringParts {
  const fragmentAt = connectionString.includes('#') ? connectionString.indexOf('#') : connectionString.length;
  const beforeFragment = connectionString.slice(0, fragmentAt);
  const fragment = connectionString.slice(fragmentAt);

  if (!beforeFragment.includes('?')) {
    return { fragment, head: beforeFragment, query: '' };
  }

  const queryAt = beforeFragment.indexOf('?');

  return { fragment, head: beforeFragment.slice(0, queryAt), query: beforeFragment.slice(queryAt + 1) };
}

/**
 * The query with every `options` param taken out and every other one left as
 * written. Each `&`-separated piece is decoded alone, so `option%73` counts as
 * `options`, as it does for node-postgres.
 */
function withoutOptions(query: string): string {
  return query
    .split('&')
    .filter((piece) => !new URLSearchParams(piece).has('options'))
    .join('&');
}

/** Joins what {@link splitAtQuery} cut, with `query` in place of the original, and no `?` when it is empty. */
function joinAtQuery(head: string, query: string, fragment: string): string {
  return query === '' ? `${head}${fragment}` : `${head}?${query}${fragment}`;
}
