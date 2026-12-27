import type { Attributes } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { QueryWithholdingSpanProcessor } from './query-withholding.span-processor';

const RETURN_PATH = '/api/users/me/upstream-accounts/steam/return';
const STEAM_QUERY = 'state=s1&openid.claimed_id=https%3A%2F%2Fsteamcommunity.com%2Fopenid%2Fid%2F76561197960287930';

describe('QueryWithholdingSpanProcessor (#935)', () => {
  let processor: QueryWithholdingSpanProcessor;
  let exporter: InMemorySpanExporter;
  let provider: TracerProvider;

  /** Starts and ends a span with `attributes`, through the processor as the SDK runs it, and answers what was exported. */
  const exported = (attributes: Attributes): Attributes => {
    provider.getTracer('spec').startSpan('GET', { attributes }).end();
    const [span] = exporter.getFinishedSpans();

    return span.attributes;
  };

  beforeEach(() => {
    processor = new QueryWithholdingSpanProcessor();
    exporter = new InMemorySpanExporter();
    provider = new TracerProvider({ spanProcessors: [processor, new SimpleSpanProcessor({ exporter })] });
  });

  afterEach(() => provider.shutdown());

  it("drops the query from the HTTP server span's older address attributes for a withheld path", () => {
    processor.withholdQueryFor([RETURN_PATH]);

    const attributes = exported({
      'http.url': `http://localhost:33333${RETURN_PATH}?${STEAM_QUERY}`,
      'http.target': `${RETURN_PATH}?${STEAM_QUERY}`,
      'http.method': 'GET',
    });

    expect(attributes).toEqual({
      'http.url': `http://localhost:33333${RETURN_PATH}`,
      'http.target': RETURN_PATH,
      'http.method': 'GET',
    });
  });

  it("removes url.query from the HTTP server span's current attributes for a withheld path", () => {
    processor.withholdQueryFor([RETURN_PATH]);

    const attributes = exported({ 'url.path': RETURN_PATH, 'url.query': STEAM_QUERY, 'url.scheme': 'http' });

    expect(attributes).toEqual({ 'url.path': RETURN_PATH, 'url.scheme': 'http' });
  });

  it("drops the query from the NestJS handler span's original URL for a withheld path", () => {
    processor.withholdQueryFor([RETURN_PATH]);

    expect(exported({ 'http.url': `${RETURN_PATH}?${STEAM_QUERY}` })).toEqual({ 'http.url': RETURN_PATH });
    exporter.reset();
    expect(exported({ 'url.full': `${RETURN_PATH}?${STEAM_QUERY}` })).toEqual({ 'url.full': RETURN_PATH });
  });

  it('matches the path as Express routes it: any case, with a trailing slash', () => {
    processor.withholdQueryFor([RETURN_PATH]);

    const attributes = exported({ 'http.target': `${RETURN_PATH.toUpperCase()}/?${STEAM_QUERY}` });

    expect(attributes).toEqual({ 'http.target': `${RETURN_PATH.toUpperCase()}/` });
  });

  it("drops the query for a route that holds a parameter, and keeps its neighbours' (#876)", () => {
    processor.withholdQueryFor(['/api/events/:eventId/offered-games']);

    expect(exported({ 'url.path': '/api/events/e1/offered-games', 'url.query': 'q=catan' })).toEqual({
      'url.path': '/api/events/e1/offered-games',
    });
    exporter.reset();
    const neighbour = { 'url.path': '/api/events/e1/lineup', 'url.query': 'page=2' };
    expect(exported(neighbour)).toEqual(neighbour);
  });

  // The HTTP instrumentation reads `url.path` through a URL parser, which
  // resolves `%2E%2E`, while Express routes it as the route's parameter.
  it.each([
    ['a path', '/api/events/%2E%2E/offered-games'],
    ['an absolute address', 'http://localhost:33333/api/events/%2E%2E/offered-games'],
    ['a path with a trailing slash', '/api/events/%2E%2E/offered-games/'],
  ])('drops the query when the parameter is a dot segment, in %s (#876)', (_, address) => {
    processor.withholdQueryFor(['/api/events/:eventId/offered-games']);
    const sent = `${address}?q=sekret-search`;
    const path = address.replace('http://localhost:33333', '');

    const server = exported({
      'url.path': '/api/offered-games',
      'url.query': 'q=sekret-search',
      ...processor.incomingRequestAttributes(sent),
    });
    expect(server).toEqual({ 'url.path': path });

    exporter.reset();
    expect(exported({ 'http.url': sent })).toEqual({ 'http.url': address });
  });

  it('drops the query when an absolute address holds backslashes for slashes (#876)', () => {
    processor.withholdQueryFor(['/api/events/:eventId/offered-games']);

    const server = exported({
      'url.path': '/api/offered-games',
      'url.query': 'q=sekret-search',
      ...processor.incomingRequestAttributes('http://localhost\\api\\events\\%2E%2E\\offered-games?q=sekret-search'),
    });

    expect(server).not.toHaveProperty(['url.query']);
  });

  it('answers no path of its own for a request whose query is kept (#876)', () => {
    processor.withholdQueryFor(['/api/events/:eventId/offered-games']);

    expect(processor.incomingRequestAttributes('/api/events/%2E%2E/lineup?page=2')).toEqual({});
  });

  it("keeps another path's query", () => {
    processor.withholdQueryFor([RETURN_PATH]);

    const attributes = {
      'http.target': '/api/games/search?q=catan',
      'url.path': '/api/games/search',
      'url.query': 'q=catan',
    };

    expect(exported(attributes)).toEqual(attributes);
  });

  it('keeps every query until a path is withheld', () => {
    const attributes = { 'http.target': `${RETURN_PATH}?${STEAM_QUERY}` };

    expect(exported(attributes)).toEqual(attributes);
  });

  it('leaves a span that records no request alone', () => {
    processor.withholdQueryFor([RETURN_PATH]);

    expect(exported({ 'db.system': 'postgresql' })).toEqual({ 'db.system': 'postgresql' });
  });

  describe('a route whose last segment is withheld (#1548)', () => {
    const ROUTE = '/api/events/:eventId/chat/messages/:messageId/reactions/:emoji';
    const REACTIONS = '/api/events/e1/chat/messages/m1/reactions';
    const EMOJI = '%F0%9F%91%8D';

    beforeEach(() => processor.withholdLastSegmentFor([ROUTE]));

    it("withholds it from the HTTP server span's path, and drops the query", () => {
      const attributes = exported({
        'url.path': `${REACTIONS}/${EMOJI}`,
        'url.query': `again=${EMOJI}`,
        'url.scheme': 'http',
      });

      expect(attributes).toEqual({ 'url.path': `${REACTIONS}/[withheld]`, 'url.scheme': 'http' });
    });

    it('withholds it from every attribute that holds an address', () => {
      const address = `${REACTIONS}/${EMOJI}?q=1`;

      const attributes = exported({
        'http.url': `http://localhost:33333${address}`,
        'http.target': address,
        'url.full': address,
      });

      expect(attributes).toEqual({
        'http.url': `${REACTIONS}/[withheld]`,
        'http.target': `${REACTIONS}/[withheld]`,
        'url.full': `${REACTIONS}/[withheld]`,
      });
    });

    // The router instrumentation reads the path a wildcard middleware matched
    // into `req.baseUrl`, and records that as the span's route.
    it("withholds it from a middleware span's route, which holds the request's path", () => {
      expect(exported({ 'http.route': `${REACTIONS}/${EMOJI}` })).toEqual({
        'http.route': `${REACTIONS}/[withheld]`,
      });
    });

    it('keeps a route named by its pattern', () => {
      expect(exported({ 'http.route': ROUTE })).toEqual({ 'http.route': ROUTE });
    });

    it('keeps another request as it is', () => {
      const attributes = { 'url.path': '/api/games', 'url.query': 'q=catan', 'http.route': '/api/games' };

      expect(exported(attributes)).toEqual(attributes);
    });

    // The HTTP instrumentation reads `url.path` through a URL parser, which
    // resolves `%2E%2E` and so would hide the route from the match.
    it("answers the server span's path as the request sent it, for the instrumentation to start with", () => {
      const sent = `/api/events/%2E%2E/chat/messages/m1/reactions/${EMOJI}?q=1`;

      expect(processor.incomingRequestAttributes(sent)).toEqual({
        'url.path': '/api/events/%2E%2E/chat/messages/m1/reactions/[withheld]',
      });
      expect(processor.incomingRequestAttributes('/api/games?q=1')).toEqual({});
      expect(processor.incomingRequestAttributes(undefined)).toEqual({});
    });
  });
});
