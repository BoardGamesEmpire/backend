import type { LastSegmentWithholder, RouteMatcher } from '@bge/logger';
import { buildLastSegmentWithholder, buildRouteMatcher } from '@bge/logger';
import type { Attributes } from '@opentelemetry/api';
import type { Span, SpanProcessor } from '@opentelemetry/sdk-trace';

/**
 * The attributes a request's address is recorded under, query string
 * included: the HTTP instrumentation's server span writes `http.url` and
 * `http.target` under the older conventions, the NestJS instrumentation's
 * handler span writes `http.url` or `url.full` as the request's original URL.
 */
const ADDRESS_ATTRIBUTES = ['http.url', 'http.target', 'url.full'] as const;

/** The query string alone, as the HTTP instrumentation writes it under the current conventions. */
const QUERY_ATTRIBUTE = 'url.query';

/** Where a span's request path is read from, the attribute that holds it alone first. */
const PATH_ATTRIBUTES = ['url.path', ...ADDRESS_ATTRIBUTES] as const;

/**
 * Every attribute that can hold a request's path. `http.route` names a route's
 * pattern, except on a span the router instrumentation starts for a middleware
 * mounted with a wildcard, where it holds the path that wildcard matched.
 */
const LAST_SEGMENT_ATTRIBUTES = [...PATH_ATTRIBUTES, 'http.route'] as const;

/** `address` up to its query string. */
const withoutQuery = (address: string): string => address.split('?', 1)[0] ?? address;

/**
 * The path of a request's address as it was sent, dot segments included, with
 * no origin, query or fragment. A URL parser would resolve the dot segments.
 */
const sentPath = (address: string): string =>
  (address.split(/[?#]/, 1)[0] ?? '').replace(/^[a-z][a-z\d+.-]*:\/\/[^/\\]*/i, '');

/** The Span API sets attributes but has no way to remove one. */
function removeQuery(span: Span): void {
  Reflect.deleteProperty(span.attributes, QUERY_ATTRIBUTE);
}

/**
 * The address a span records its request by, a path or an absolute URL, or
 * undefined for a span that records no request. It is left unparsed: a URL
 * parser resolves dot segments, which Express routes as they are sent.
 */
function requestAddress(span: Span): string | undefined {
  for (const key of PATH_ATTRIBUTES) {
    const value = span.attributes[key];
    if (typeof value === 'string') {
      return value;
    }
  }

  return undefined;
}

/**
 * OpenTelemetry {@link SpanProcessor} that keeps parts of a request's address
 * out of the spans, as the api's request log does:
 *
 * - The query string, for the paths it is told to withhold it for. The Steam
 *   sign-in's return carries the SteamID in its query, and unlinking deletes
 *   the SteamID, so it must not stay in a trace backend either (#935).
 * - The last segment, and the query, for the routes it is told to withhold
 *   them for. A reaction's route ends in the emoji the caller chose (#1548).
 *
 * The instrumentations record the address as the span starts, so `onStart`
 * rewrites each attribute that holds one and removes `url.query`. The span is
 * the SDK's own, still open, and nothing reads its attributes before the
 * export processors see the span end. It runs first, ahead of every other
 * processor.
 *
 * The paths are added after the SDK starts, through {@link withholdQueryFor}
 * and {@link withholdLastSegmentFor}: the lists name routes from feature libs,
 * and importing those before the SDK starts would leave the modules they load
 * uninstrumented. No request is served before the app adds them.
 */
export class QueryWithholdingSpanProcessor implements SpanProcessor {
  private readonly paths: string[] = [];
  private readonly patterns: string[] = [];
  private withholdLastSegment: LastSegmentWithholder = buildLastSegmentWithholder([]);
  private withholdsQuery: RouteMatcher = buildRouteMatcher([]);

  /**
   * Withholds the query of a request to any of `paths`, global prefix
   * included (`/api/...`), from every span that starts from now on. A path may
   * be a route pattern. See {@link buildRouteMatcher}.
   */
  withholdQueryFor(paths: readonly string[]): void {
    this.paths.push(...paths);
    this.withholdsQuery = buildRouteMatcher(this.paths);
  }

  /**
   * Withholds the last segment, and the query, of a request to any of the
   * route `patterns`, global prefix included, from every span that starts from
   * now on. See {@link buildLastSegmentWithholder}.
   */
  withholdLastSegmentFor(patterns: readonly string[]): void {
    this.patterns.push(...patterns);
    this.withholdLastSegment = buildLastSegmentWithholder(this.patterns);
  }

  /**
   * The attributes the HTTP instrumentation's server span starts with in place
   * of its own, for a request whose last segment or query is withheld. It
   * reads `url.path` through a URL parser, which resolves dot segments, so an
   * id of `%2E%2E` would leave no route for `onStart` to match. `onStart`
   * removes the query, by the path answered here.
   */
  incomingRequestAttributes(url: string | undefined): Attributes {
    if (url === undefined) {
      return {};
    }

    const path = this.withholdLastSegment(url) ?? (this.withholdsQuery(url) ? sentPath(url) : undefined);

    return path === undefined ? {} : { 'url.path': path };
  }

  onStart(span: Span): void {
    this.withholdSegmentOf(span);
    this.withholdQueryOf(span);
  }

  onEnd(): void {
    // No-op: what is withheld is gone from the span once it starts.
  }

  async shutdown(): Promise<void> {
    // No buffered state to flush.
  }

  async forceFlush(): Promise<void> {
    // No buffered state to flush.
  }

  private withholdSegmentOf(span: Span): void {
    let withheldAny = false;
    for (const key of LAST_SEGMENT_ATTRIBUTES) {
      const value = span.attributes[key];
      if (typeof value !== 'string') {
        continue;
      }

      const withheld = this.withholdLastSegment(value);
      if (withheld !== undefined) {
        span.setAttribute(key, withheld);
        withheldAny = true;
      }
    }

    if (withheldAny) {
      removeQuery(span);
    }
  }

  private withholdQueryOf(span: Span): void {
    if (this.paths.length === 0) {
      return;
    }

    const address = requestAddress(span);
    if (address === undefined || !this.withholdsQuery(address)) {
      return;
    }

    for (const key of ADDRESS_ATTRIBUTES) {
      const value = span.attributes[key];
      if (typeof value === 'string') {
        span.setAttribute(key, withoutQuery(value));
      }
    }

    removeQuery(span);
  }
}
