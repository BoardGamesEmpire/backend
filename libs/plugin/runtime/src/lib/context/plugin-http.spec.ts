import { PluginActivityCounter } from '@bge/database';
import type {
  SafeHttpRequestOptions,
  SafeHttpResponse,
  SecureHttpService,
  SsrfRejectionReason,
} from '@bge/secure-http';
import {
  HostNotAllowedError,
  InvalidRequestUrlError,
  OutboundNetworkError,
  RedirectLimitExceededError,
  RedirectSchemeDowngradeError,
  RedirectToDisallowedTargetError,
  RequestTimeoutError,
  ResponseTooLargeError,
  SsrfRejectionError,
} from '@bge/secure-http';
import type { UpstreamFetch } from '@boardgamesempire/gateway-driver-contract';
import type { PluginHttpRequest } from '@boardgamesempire/plugin-contract';
import type { OutboundHost } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { PluginActivityRefusal, PluginActivitySample } from '../activity/plugin-activity.types';
import { PluginHttpRequestFailedError, PluginOutboundDomainNotDeclaredError } from './context.errors';
import { buildPluginHttp } from './plugin-http';

describe('buildPluginHttp', () => {
  const slug = 'demo-gateway';
  const pluginId = 'plugin-1';
  const installedAt = new Date('2026-01-01T00:00:00.000Z');
  const declared = (): readonly OutboundHost[] => [{ hostname: 'api.example.com', port: null }];

  let request: jest.Mock;
  let secureHttp: Pick<SecureHttpService, 'request'>;
  let record: jest.Mock<void, [PluginActivitySample]>;

  /** Every refusal logs a warn (#67); silenced for every test, and read by the ones that check the line. */
  let warn: jest.SpyInstance;

  const bytesOf = (text: string): ArrayBuffer => {
    const encoded = new TextEncoder().encode(text);
    return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
  };

  const answer = (overrides: Partial<SafeHttpResponse<ArrayBuffer>> = {}): SafeHttpResponse<ArrayBuffer> => ({
    status: 200,
    statusText: 'OK',
    headers: {},
    body: new ArrayBuffer(0),
    raw: new ArrayBuffer(0),
    durationMs: 1,
    finalUrl: 'https://api.example.com/',
    redirectCount: 0,
    setCookie: [],
    ...overrides,
  });

  /** The options the client handed to the secure HTTP service on a call. */
  const optionsOf = (call = 0): SafeHttpRequestOptions => request.mock.calls[call][1];

  beforeEach(() => {
    request = jest.fn().mockResolvedValue(answer());
    secureHttp = { request } as unknown as Pick<SecureHttpService, 'request'>;
    record = jest.fn<void, [PluginActivitySample]>();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('passes a declared host through under the outbound HTTP policy (#1083)', async () => {
    request.mockResolvedValue(
      answer({
        status: 201,
        headers: { 'content-type': 'application/json', 'x-trace': 't-1' },
        body: bytesOf('{"ok":true}'),
      }),
    );
    const controller = new AbortController();
    const http = buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record);

    const response = await http.fetch('https://api.example.com/v1/games?id=7', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"q":"catan"}',
      signal: controller.signal,
    });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      'https://api.example.com/v1/games?id=7',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'content-type': 'application/json' }),
        body: '{"q":"catan"}',
        signal: controller.signal,
        responseType: 'arraybuffer',
        allowHost: expect.any(Function),
      }),
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('x-trace')).toBe('t-1');
    expect(await response.json()).toEqual({ ok: true });
  });

  // The contract types GET and POST, but a JavaScript plugin can write
  // 'post', which the server's HTTP client would put on the wire as written.
  // It sends the method in capitals, as a request from a separate process
  // is read (#197).
  it('sends the method a plugin names in capitals (#197)', async () => {
    request.mockResolvedValue(answer({ status: 200, headers: {}, body: bytesOf('') }));
    const http = buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record);

    await http.fetch('https://api.example.com/', {
      method: 'post' as PluginHttpRequest['method'],
      headers: {},
    });

    expect(optionsOf().method).toBe('POST');
  });

  // The service asks the rule with `URL.hostname` of every hop. The plugin's
  // hosts are bare lowercase names, so a host in capitals or written with the
  // DNS root's trailing dot is still that host; anything else is not, an IP
  // literal included (#1083).
  it('allowHost accepts a declared host in capitals or with a trailing dot, and nothing else (#1083)', async () => {
    await buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record).fetch('https://api.example.com/', {
      method: 'GET',
      headers: {},
    });
    const allowHost = optionsOf().allowHost as (hostname: string, port: number) => boolean;

    expect(allowHost('API.Example.com', 443)).toBe(true);
    expect(allowHost('api.example.com.', 80)).toBe(true);
    for (const hostname of ['evil.example.com', 'example.com', 'sub.api.example.com', '1.2.3.4', 'api.example.com..']) {
      expect([hostname, allowHost(hostname, 443)]).toEqual([hostname, false]);
    }
  });

  // A plugin recognises the refusal by its own runtime's code, without
  // importing the secure HTTP lib. The message names the hostname and never
  // the URL, whose query can carry a token (#1083).
  it("turns a host refusal into the plugin's own coded error (#1083)", async () => {
    const refusals = [
      new HostNotAllowedError('evil.example.com', 443),
      new RedirectToDisallowedTargetError(
        'https://api.example.com/r?token=s3cret',
        'https://evil.example.com/x?token=s3cret',
        new HostNotAllowedError('evil.example.com', 443),
      ),
    ];

    for (const refusal of refusals) {
      request.mockRejectedValueOnce(refusal);

      const err = await buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record)
        .fetch('https://api.example.com/r?token=s3cret', { method: 'GET', headers: {} })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(PluginOutboundDomainNotDeclaredError);
      expect(err).toMatchObject({
        code: 'PLUGIN_OUTBOUND_DOMAIN_NOT_DECLARED',
        slug,
        hostname: 'evil.example.com',
        port: 443,
      });
      expect((err as Error).message).toContain("'evil.example.com:443'");
      expect((err as Error).message).not.toContain('s3cret');
    }
  });

  // The secure HTTP service's errors name the whole URL, and a redirect's
  // target, in their message and fields. A DataGateway driver may put a
  // secret in a URL's query and copy `err.message` into its log and its
  // answer to the searching user, so a failure reaches the plugin as the
  // runtime's own error: the service's code and the host the plugin asked
  // for, nothing else, and no `cause` a logger could print (#1083).
  describe('a failed request names the host, never the URL (#1083)', () => {
    const asked = 'https://api.example.com/v1/secret-path?token=s3cret';
    const redirectTarget = 'https://internal.example.com/admin?token=s3cret';

    /** Everything a log line could print from the error. */
    const printed = (err: Error): string[] => [JSON.stringify(err), err.message, err.stack ?? ''];

    it.each([
      ['a timeout', 'REQUEST_TIMEOUT', new RequestTimeoutError(asked, 5_000)],
      [
        'a network error',
        'OUTBOUND_NETWORK_ERROR',
        new OutboundNetworkError(asked, new Error(`connect ECONNRESET for ${asked}`)),
      ],
      [
        'a redirect the outbound HTTP policy refuses',
        'REDIRECT_DENIED',
        new RedirectToDisallowedTargetError(
          asked,
          redirectTarget,
          new SsrfRejectionError('internal.example.com', 'private-range', '10.0.0.1'),
        ),
      ],
      ['an address the policy refuses', 'SSRF_REJECTION', new SsrfRejectionError('api.example.com', 'private-range')],
      ['too many redirects', 'REDIRECT_LIMIT_EXCEEDED', new RedirectLimitExceededError(asked, 5)],
      ['an answer over the size limit', 'RESPONSE_TOO_LARGE', new ResponseTooLargeError(asked, 10)],
      ['a scheme the client cannot send', 'INVALID_REQUEST_URL', new InvalidRequestUrlError(asked, 'invalid-scheme')],
    ])("%s rejects as the runtime's own coded error (#1083)", async (_label, code, failure) => {
      request.mockRejectedValueOnce(failure);

      const err = (await buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record)
        .fetch(asked, { method: 'GET', headers: {} })
        .catch((e: unknown) => e)) as Error;

      expect(err).toBeInstanceOf(PluginHttpRequestFailedError);
      expect(err).toMatchObject({ code, slug, hostname: 'api.example.com' });
      expect(err).not.toHaveProperty('cause');
      for (const text of printed(err)) {
        expect(text).not.toContain('secret-path');
        expect(text).not.toContain('s3cret');
        expect(text).not.toContain('internal.example.com');
      }
    });

    // Node's URL parser puts the input on its TypeError, so that error must
    // not reach the plugin either.
    it("refuses a URL it can't parse with the runtime's own coded error, without calling out (#1083)", async () => {
      const err = (await buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record)
        .fetch('api.example.com/v1/secret-path?token=s3cret', { method: 'GET', headers: {} })
        .catch((e: unknown) => e)) as Error;

      expect(err).toBeInstanceOf(PluginHttpRequestFailedError);
      expect(err).toMatchObject({ code: 'INVALID_REQUEST_URL', slug, hostname: null });
      expect(err).not.toHaveProperty('cause');
      for (const text of printed(err)) {
        expect(text).not.toContain('secret-path');
        expect(text).not.toContain('s3cret');
      }

      expect(request).not.toHaveBeenCalled();
    });

    // `new URL` parses these, with an empty hostname. There is no host to
    // name, so the plugin gets the null the contract promises, not ''.
    it.each(['file:///etc/secret-path?token=s3cret', 'mailto:s3cret@example.com', 'data:text/plain,s3cret'])(
      'refuses %s, a URL that names no host, with a null hostname and without calling out (#1083)',
      async (url) => {
        const err = (await buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record)
          .fetch(url, { method: 'GET', headers: {} })
          .catch((e: unknown) => e)) as Error;

        expect(err).toBeInstanceOf(PluginHttpRequestFailedError);
        expect(err).toMatchObject({ code: 'INVALID_REQUEST_URL', slug, hostname: null });
        for (const text of printed(err)) {
          expect(text).not.toContain('s3cret');
          expect(text).not.toContain("''");
        }

        expect(request).not.toHaveBeenCalled();
      },
    );

    it('lets an error that is not a request failure propagate as it is (#1083)', async () => {
      const bug = new TypeError('a bug in the service');
      request.mockRejectedValueOnce(bug);

      await expect(
        buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record).fetch('https://api.example.com/', {
          method: 'GET',
          headers: {},
        }),
      ).rejects.toBe(bug);
    });
  });

  // A JavaScript plugin can name any method. One the server's HTTP client
  // doesn't send never reaches it, and nothing is counted, as a request from
  // a separate process is refused before it is answered (#197).
  it.each(['TRACE', 'trace', 'CONNECT'])(
    "refuses a %s request, which the server's HTTP client doesn't send, counting nothing (#197)",
    async (method) => {
      const http = buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record);

      await expect(
        http.fetch('https://api.example.com/', { method: method as PluginHttpRequest['method'], headers: {} }),
      ).rejects.toMatchObject({ name: 'TypeError' });
      expect(request).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    },
  );

  describe("the plugin's hosts as they stand (#1293)", () => {
    const get = { method: 'GET', headers: {} } as const;
    const nas: OutboundHost = { hostname: 'nas', port: 8000 };

    /** Answers as the service does: it asks the rule, and refuses what the rule refuses. */
    const askingTheRule = async (url: string, options: SafeHttpRequestOptions): Promise<unknown> => {
      const { hostname, port } = new URL(url);
      const asked = port === '' ? 80 : Number(port);

      if (options.allowHost?.(hostname, asked) !== true) {
        throw new HostNotAllowedError(hostname, asked);
      }

      return answer();
    };

    it("reaches a host the server's settings name, on its port only (#1293, #1332)", async () => {
      request.mockImplementation(askingTheRule);
      const http = buildPluginHttp(slug, pluginId, installedAt, () => [nas], secureHttp, record);

      await expect(http.fetch('http://nas:8000/v1', get)).resolves.toMatchObject({ status: 200 });
      await expect(http.fetch('http://nas/v1', get)).rejects.toMatchObject({
        code: 'PLUGIN_OUTBOUND_DOMAIN_NOT_DECLARED',
        hostname: 'nas',
        port: 80,
      });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('nas:80');
      expect(record.mock.calls.map(([{ counter, label }]) => [counter, label])).toEqual([
        [PluginActivityCounter.OutboundCall, 'nas'],
        [PluginActivityCounter.Refusal, 'undeclared_host'],
      ]);
    });

    it('uses them as they are at each request, with no restart (#1293)', async () => {
      request.mockImplementation(askingTheRule);
      let hosts: readonly OutboundHost[] = [];
      const http = buildPluginHttp(slug, pluginId, installedAt, () => hosts, secureHttp, record);

      await expect(http.fetch('http://nas:8000/', get)).rejects.toMatchObject({ hostname: 'nas' });
      hosts = [nas];
      await expect(http.fetch('http://nas:8000/', get)).resolves.toMatchObject({ status: 200 });
      hosts = [{ hostname: 'other', port: null }];
      await expect(http.fetch('http://nas:8000/', get)).rejects.toMatchObject({ hostname: 'nas' });
    });

    it('keeps one rule for a whole request when the settings change during it (#1293)', async () => {
      let hosts: readonly OutboundHost[] = [nas];
      const answers: (boolean | undefined)[] = [];
      request.mockImplementation(async (_url: string, options: SafeHttpRequestOptions) => {
        answers.push(options.allowHost?.('nas', 8000));
        hosts = [];
        answers.push(options.allowHost?.('nas', 8000));

        return answer();
      });
      const http = buildPluginHttp(slug, pluginId, installedAt, () => hosts, secureHttp, record);

      await http.fetch('http://nas:8000/', get);

      expect(answers).toEqual([true, true]);
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ counter: PluginActivityCounter.OutboundCall, label: 'nas', failed: false }),
      );
    });
  });

  // The secure HTTP service hands back the bytes as they arrived and doesn't
  // decompress, and the plugin's Response is built from them: a gzip answer
  // would break `response.json()`. So the client asks for the identity
  // encoding whatever the plugin passed, in any letter case (#1083).
  it('never asks for compression (#1083)', async () => {
    await buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record).fetch('https://api.example.com/', {
      method: 'GET',
      headers: { 'Accept-Encoding': 'gzip', 'ACCEPT-ENCODING': 'br', 'accept-encoding': 'zstd', 'x-api-key': 'k' },
    });

    expect(optionsOf().headers).toEqual({ 'x-api-key': 'k', 'accept-encoding': 'identity' });
  });

  // The Response constructor refuses a body, even an empty one, for these
  // statuses, so the answer's empty bytes must not be handed to it.
  it('builds a bodiless Response for 204, 205 and 304 (#1083)', async () => {
    for (const status of [204, 205, 304]) {
      request.mockResolvedValueOnce(answer({ status, headers: { etag: '"v1"' } }));

      const response = await buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record).fetch(
        'https://api.example.com/',
        {
          method: 'GET',
          headers: {},
        },
      );

      expect([status, response.status, response.body]).toEqual([status, status, null]);
      expect(response.headers.get('etag')).toBe('"v1"');
    }
  });

  // The service reports a cancelled request as a network error. A
  // DataGateway driver cancels on purpose, when its caller unsubscribes, and
  // must be able to tell that from an upstream outage, so the rejection is
  // the signal's own reason, as with fetch (#1083).
  describe('a request the plugin cancels (#1083)', () => {
    const asked = 'https://api.example.com/v1/games?token=s3cret';

    it("rejects with the signal's reason, an AbortError by default (#1083)", async () => {
      const controller = new AbortController();
      request.mockImplementationOnce(async () => {
        controller.abort();
        throw new OutboundNetworkError(asked, new Error('This operation was aborted'));
      });

      const err = (await buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record)
        .fetch(asked, { method: 'GET', headers: {}, signal: controller.signal })
        .catch((e: unknown) => e)) as Error;

      expect(err).toBe(controller.signal.reason);
      expect(err.name).toBe('AbortError');
      expect(err.message).not.toContain('s3cret');
    });

    it('rejects with the reason the plugin gave (#1083)', async () => {
      const reason = new Error('the search was unsubscribed');
      request.mockRejectedValueOnce(new OutboundNetworkError(asked, reason));

      await expect(
        buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record).fetch(asked, {
          method: 'GET',
          headers: {},
          signal: AbortSignal.abort(reason),
        }),
      ).rejects.toBe(reason);
    });

    it('still reports a failure as a failure while the signal is not aborted (#1083)', async () => {
      request.mockRejectedValueOnce(new OutboundNetworkError(asked, new Error('connect ECONNRESET')));

      await expect(
        buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record).fetch(asked, {
          method: 'GET',
          headers: {},
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: 'OUTBOUND_NETWORK_ERROR', hostname: 'api.example.com' });
    });

    it('does not hide a bug behind the cancellation (#1083)', async () => {
      const bug = new TypeError('a bug in the service');
      request.mockRejectedValueOnce(bug);

      await expect(
        buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record).fetch(asked, {
          method: 'GET',
          headers: {},
          signal: AbortSignal.abort(),
        }),
      ).rejects.toBe(bug);
    });
  });

  // The Response constructor takes a status from 200 to 599 only, and takes
  // neither a URL nor a redirect flag. fetch hands back all of them, and a
  // DataGateway driver written against fetch reads them (#1083).
  describe('what the Response constructor does not take (#1083)', () => {
    const get = (url = 'https://api.example.com/'): Promise<Response> =>
      buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record).fetch(url, {
        method: 'GET',
        headers: {},
      });

    // Some upstreams answer outside the registered range: 999 is a known
    // "request denied". fetch resolves with it, and so does this client.
    it.each([999, 600, 199])('resolves a status the constructor refuses: %d (#1083)', async (status) => {
      request.mockResolvedValueOnce(answer({ status, body: bytesOf('denied') }));

      const response = await get();

      expect([response.status, response.ok]).toEqual([status, false]);
      expect(await response.clone().text()).toBe('denied');
      expect([response.clone().status, response.clone().ok]).toEqual([status, false]);
    });

    it('keeps ok true for a 2xx status and false for any other (#1083)', async () => {
      for (const [status, ok] of [
        [200, true],
        [299, true],
        [301, false],
        [404, false],
        [503, false],
      ] as const) {
        request.mockResolvedValueOnce(answer({ status }));

        const response = await get();

        expect([status, response.status, response.ok]).toEqual([status, status, ok]);
      }
    });

    it('carries the URL that answered and whether a redirect led there (#1083)', async () => {
      request.mockResolvedValueOnce(answer({ finalUrl: 'https://api.example.com/v2/games?page=1', redirectCount: 2 }));

      const response = await get('https://api.example.com/v1/games');

      expect([response.url, response.redirected]).toEqual(['https://api.example.com/v2/games?page=1', true]);
      expect(new URL('?page=2', response.url).href).toBe('https://api.example.com/v2/games?page=2');
      const copy = response.clone().clone();
      expect([copy.url, copy.redirected]).toEqual([response.url, true]);
    });

    it('says no redirect happened when none did (#1083)', async () => {
      const response = await get();

      expect([response.url, response.redirected]).toEqual(['https://api.example.com/', false]);
    });

    // A driver reports the reason phrase when a request fails, as the IGDB
    // driver's token request does. The constructor throws on a character
    // outside Latin-1, which a UTF-8 status line can hold (#1083).
    it.each([
      [503, 'Service Unavailable'],
      [999, 'Request denied ✓'],
      [204, ''],
    ])('carries the reason phrase of a %d, a copy too (#1083)', async (status, statusText) => {
      request.mockResolvedValueOnce(answer({ status, statusText }));

      const response = await get();

      expect([response.status, response.statusText]).toEqual([status, statusText]);
      expect(response.clone().clone().statusText).toBe(statusText);
    });
  });

  // The service joins a repeated header with a comma, and a cookie's Expires
  // date holds one, so joined cookies can't be split again. The client takes
  // them from the service's own list (#1083).
  it('keeps each Set-Cookie header by itself (#1083)', async () => {
    const cookies = ['a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT', 'b=2'];
    request.mockResolvedValueOnce(
      answer({ headers: { 'set-cookie': cookies.join(', '), 'x-trace': 't-1' }, setCookie: cookies }),
    );

    const response = await buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record).fetch(
      'https://api.example.com/',
      {
        method: 'GET',
        headers: {},
      },
    );

    expect(response.headers.getSetCookie()).toEqual(cookies);
    expect(response.headers.get('x-trace')).toBe('t-1');
  });

  // A data-gateway plugin hands its client to its DataGateway driver as the
  // driver's upstream fetch. The plugin contract can't import the gateway
  // contract, so this assignment, checked by the typecheck, is what keeps the
  // two shapes together (#1083).
  it('fits where a DataGateway driver takes its upstream fetch (#1083)', () => {
    const fetch: UpstreamFetch = buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record).fetch;

    expect(fetch).toBeInstanceOf(Function);
  });

  // Each fetch is counted once, as an outbound call to the declared host or
  // as a refusal with a fixed reason. A refused host is never a label: a
  // server admin reading the counts must not learn where a plugin tried to
  // go from them. The refusal's log line is where the host goes (#67).
  describe('counts each fetch for plugin activity (#67)', () => {
    const asked = 'https://api.example.com/v1/games?token=s3cret';

    /** The one warn line the fetch logged. */
    const theLogLine = (): string => {
      expect(warn).toHaveBeenCalledTimes(1);
      return String(warn.mock.calls[0][0]);
    };

    /** The failed outbound call a redirect refused mid-chain still counts for the first request. */
    const failedCall: PluginActivitySample = {
      pluginId,
      installedAt,
      slug,
      counter: PluginActivityCounter.OutboundCall,
      label: 'api.example.com',
      failed: true,
      durationMs: expect.any(Number),
    };

    const fetchOnce = (url = asked, init: Partial<PluginHttpRequest> = {}): Promise<unknown> =>
      buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record)
        .fetch(url, { method: 'GET', headers: {}, ...init })
        .catch((e: unknown) => e);

    /** The one sample the fetch recorded. */
    const theSample = (): PluginActivitySample => {
      expect(record).toHaveBeenCalledTimes(1);
      return record.mock.calls[0][0];
    };

    const refusal = (label: PluginActivityRefusal): PluginActivitySample => ({
      pluginId,
      installedAt,
      slug,
      counter: PluginActivityCounter.Refusal,
      label,
      failed: false,
    });

    it('counts a declared host that answers as one outbound call, timed, under its canonical name (#67)', async () => {
      const response = (await fetchOnce('https://API.Example.com./v1/games')) as Response;

      expect(response.status).toBe(200);
      const sample = theSample();
      expect(sample).toEqual({
        pluginId,
        installedAt,
        slug,
        counter: PluginActivityCounter.OutboundCall,
        label: 'api.example.com',
        failed: false,
        durationMs: expect.any(Number),
      });
      expect(sample.durationMs).toBeGreaterThanOrEqual(0);
    });

    // The host answered: whatever the status, the call went out and came
    // back. A 404 or a 503 is the upstream's answer, not a failed request.
    it.each([404, 503, 999])(
      'counts an answer with status %d as an outbound call that did not fail (#67)',
      async (status) => {
        request.mockResolvedValueOnce(answer({ status }));

        await fetchOnce();

        expect(theSample()).toMatchObject({ counter: PluginActivityCounter.OutboundCall, failed: false });
      },
    );

    it.each([
      ['a network error', new OutboundNetworkError(asked, new Error('connect ECONNRESET'))],
      ['a timeout', new RequestTimeoutError(asked, 5_000)],
      ['an answer over the size limit', new ResponseTooLargeError(asked, 10)],
      ['too many redirects', new RedirectLimitExceededError(asked, 5)],
    ])('counts %s as a failed outbound call to the declared host (#67)', async (_label, failure) => {
      request.mockRejectedValueOnce(failure);

      const err = await fetchOnce();

      expect(err).toBeInstanceOf(PluginHttpRequestFailedError);
      expect(theSample()).toEqual({
        pluginId,
        installedAt,
        slug,
        counter: PluginActivityCounter.OutboundCall,
        label: 'api.example.com',
        failed: true,
        durationMs: expect.any(Number),
      });
    });

    // secure-http raises HostNotAllowedError only from the plugin's own
    // `allowHost` rule, the hosts its plugin manifest declares (#67).
    it('counts a host the plugin manifest does not declare, on the first URL, as a refusal and no outbound call (#67)', async () => {
      request.mockRejectedValueOnce(new HostNotAllowedError('evil.example.com', 443));

      const err = await fetchOnce();

      expect(err).toBeInstanceOf(PluginOutboundDomainNotDeclaredError);
      expect(theSample()).toEqual(refusal('undeclared_host'));
    });

    // The first request went out and the declared host answered with the
    // redirect, so that call counts, as failed, beside the refusal (#67).
    it('counts a redirect to a host the plugin manifest does not declare as a failed outbound call and a refusal (#67)', async () => {
      request.mockRejectedValueOnce(
        new RedirectToDisallowedTargetError(
          asked,
          'https://evil.example.com/x',
          new HostNotAllowedError('evil.example.com', 443),
        ),
      );

      const err = await fetchOnce();

      expect(err).toBeInstanceOf(PluginOutboundDomainNotDeclaredError);
      expect(record.mock.calls.map(([sample]) => sample)).toEqual([failedCall, refusal('undeclared_host')]);
      expect(record.mock.calls[0][0].durationMs).toBeGreaterThanOrEqual(0);
    });

    it.each([
      ['on the first URL', new HostNotAllowedError('evil.example.com', 443)],
      [
        'on a redirect',
        new RedirectToDisallowedTargetError(
          asked,
          'https://evil.example.com/x',
          new HostNotAllowedError('evil.example.com', 443),
        ),
      ],
    ])('logs the host it refused, %s, and never the URL (#67)', async (_label, failure) => {
      request.mockRejectedValueOnce(failure);

      await fetchOnce();

      const line = theLogLine();
      expect(line).toContain(slug);
      expect(line).toContain('undeclared_host');
      expect(line).toContain('evil.example.com');
      expect(line).not.toContain('s3cret');
      expect(line).not.toContain('/x');
    });

    /** The service's rejection for a reason, on the first URL or wrapped as a redirect's cause. */
    const rejection = (reason: SsrfRejectionReason, onRedirect: boolean): Error => {
      const ssrf = new SsrfRejectionError('internal.example.com', reason, '10.0.0.1');
      return onRedirect ? new RedirectToDisallowedTargetError(asked, 'https://internal.example.com/admin', ssrf) : ssrf;
    };

    it.each(['private-range', 'admin-blocklist', 'permanent-blocklist', 'ipv4-mapped-evasion'] as const)(
      'counts the outbound HTTP policy refusing an address on the first URL (%s) as a refusal (#67)',
      async (reason) => {
        request.mockRejectedValueOnce(rejection(reason, false));

        const err = await fetchOnce();

        expect(err).toBeInstanceOf(PluginHttpRequestFailedError);
        expect(theSample()).toEqual(refusal('outbound_http_policy'));
      },
    );

    it('counts the outbound HTTP policy refusing a redirect as a failed outbound call and a refusal (#67)', async () => {
      request.mockRejectedValueOnce(rejection('private-range', true));

      const err = await fetchOnce();

      expect(err).toBeInstanceOf(PluginHttpRequestFailedError);
      expect(record.mock.calls.map(([sample]) => sample)).toEqual([failedCall, refusal('outbound_http_policy')]);
    });

    it.each([false, true])(
      'logs the address the outbound HTTP policy refused (on a redirect: %s), and never the URL (#67)',
      async (onRedirect) => {
        request.mockRejectedValueOnce(rejection('private-range', onRedirect));

        await fetchOnce();

        const line = theLogLine();
        expect(line).toContain(slug);
        expect(line).toContain('outbound_http_policy');
        expect(line).toContain('internal.example.com');
        expect(line).not.toContain('s3cret');
        expect(line).not.toContain('/admin');
      },
    );

    // secure-http reports a failed DNS lookup as an SsrfRejectionError. That
    // is an upstream outage, not the policy refusing anything, so it must
    // read as failed calls, not as a run of refusals. The scheme and URL
    // reasons are about the request, not the policy, and count the same way.
    // On a redirect the label is still the first URL's declared host (#67).
    it.each([
      ['dns-failure', false],
      ['dns-failure', true],
      ['invalid-scheme', false],
      ['invalid-url', false],
    ] as const)(
      'counts a rejection that is not the policy (%s, on a redirect: %s) as a failed outbound call to the declared host (#67)',
      async (reason, onRedirect) => {
        request.mockRejectedValueOnce(rejection(reason, onRedirect));

        const err = await fetchOnce();

        expect(err).toBeInstanceOf(PluginHttpRequestFailedError);
        expect(theSample()).toEqual({
          pluginId,
          installedAt,
          slug,
          counter: PluginActivityCounter.OutboundCall,
          label: 'api.example.com',
          failed: true,
          durationMs: expect.any(Number),
        });
      },
    );

    // Refused for every caller, not by the plugin's own hosts, so the plugin's
    // manifest is not what a server admin should look at (#1331).
    it('counts a redirect from https to http as a failed outbound call and a refusal by the policy (#1331)', async () => {
      request.mockRejectedValueOnce(
        new RedirectToDisallowedTargetError(
          asked,
          'http://api.example.com/x',
          new RedirectSchemeDowngradeError('api.example.com'),
        ),
      );

      const err = await fetchOnce();

      expect(err).toBeInstanceOf(PluginHttpRequestFailedError);
      expect(err).toMatchObject({ code: 'REDIRECT_DENIED', hostname: 'api.example.com' });
      expect(record.mock.calls.map(([sample]) => sample)).toEqual([failedCall, refusal('outbound_http_policy')]);
      // Named as what it is: no change to the policy would allow it.
      expect(theLogLine()).toContain('api.example.com, redirected from https to http');
    });

    // Cancelling is the plugin's choice, not the host failing: counted as
    // failed, a plugin that times out slow requests would look like its
    // upstream was down. A DataGateway driver call the server unsubscribes
    // from counts the same way (#67).
    it('counts a request the plugin cancels as an outbound call that did not fail, and still rejects with its reason (#67)', async () => {
      const reason = new Error('the search was unsubscribed');
      request.mockRejectedValueOnce(new OutboundNetworkError(asked, reason));

      const err = await fetchOnce(asked, { signal: AbortSignal.abort(reason) });

      expect(err).toBe(reason);
      expect(theSample()).toMatchObject({
        counter: PluginActivityCounter.OutboundCall,
        label: 'api.example.com',
        failed: false,
      });
    });

    // The service's own timeout had fired, so the upstream was too slow: a
    // failure, whatever the plugin did while the service reported it. What
    // the plugin sees doesn't change: it cancelled before the fetch settled,
    // so it gets its own reason, as fetch gives (#67).
    it('counts a timeout the plugin cancelled during as a failed call, and still rejects with its reason (#67)', async () => {
      const controller = new AbortController();
      const reason = new Error('the search was unsubscribed');
      request.mockImplementationOnce(async () => {
        controller.abort(reason);
        throw new RequestTimeoutError(asked, 5_000);
      });

      const err = await fetchOnce(asked, { signal: controller.signal });

      expect(err).toBe(reason);
      expect(theSample()).toMatchObject({
        counter: PluginActivityCounter.OutboundCall,
        label: 'api.example.com',
        failed: true,
      });
    });

    // The service refuses before it looks at the signal, so the refusal
    // stands even though the plugin had cancelled (#67).
    it('counts a redirect refused after the plugin cancelled as a failed call and a refusal (#67)', async () => {
      const controller = new AbortController();
      request.mockImplementationOnce(async () => {
        controller.abort();
        throw new RedirectToDisallowedTargetError(
          asked,
          'https://evil.example.com/x',
          new HostNotAllowedError('evil.example.com', 443),
        );
      });

      await fetchOnce(asked, { signal: controller.signal });

      expect(record.mock.calls.map(([sample]) => sample)).toEqual([failedCall, refusal('undeclared_host')]);
    });

    // A plugin retrying a refused host in a loop must not flood the log; each
    // refusal still counts. A new host is logged, once (#67).
    it('logs each refused host once, and counts every refusal (#67)', async () => {
      const http = buildPluginHttp(slug, pluginId, installedAt, declared, secureHttp, record);
      const fetchFrom = (url: string): Promise<unknown> =>
        http.fetch(url, { method: 'GET', headers: {} }).catch((e: unknown) => e);

      await fetchFrom('https://evil.example.com/a');
      await fetchFrom('https://evil.example.com/b');
      await fetchFrom('https://other.example.com/');

      expect(warn).toHaveBeenCalledTimes(2);
      expect(String(warn.mock.calls[0][0])).toContain('evil.example.com');
      expect(String(warn.mock.calls[1][0])).toContain('other.example.com');
      expect(record).toHaveBeenCalledTimes(3);
    });

    // A URL that can't be parsed, or that names no host, names none of the
    // declared hosts. It never goes out, and there is no host to label it.
    it.each(['api.example.com/v1?token=s3cret', 'file:///etc/passwd', 'mailto:s3cret@example.com'])(
      'counts %s, a URL that names no host, as an undeclared-host refusal (#67)',
      async (url) => {
        const err = await fetchOnce(url);

        expect(err).toMatchObject({ code: 'INVALID_REQUEST_URL', hostname: null });
        expect(theSample()).toEqual(refusal('undeclared_host'));
        expect(theLogLine()).not.toContain('s3cret');
      },
    );

    // The service checks the scheme before the plugin's host rule, so an
    // undeclared host can fail some other way first. It is still not a
    // declared host, and never becomes a label (#67).
    it('counts an undeclared host that fails before the host rule as a refusal, never as a label (#67)', async () => {
      request.mockRejectedValueOnce(new InvalidRequestUrlError('ftp://evil.example.com/', 'invalid-scheme'));

      const err = await fetchOnce('ftp://evil.example.com/');

      expect(err).toMatchObject({ code: 'INVALID_REQUEST_URL', hostname: 'evil.example.com' });
      expect(theSample()).toEqual(refusal('undeclared_host'));
      expect(theLogLine()).toContain('evil.example.com');
    });

    it('counts an error that is not a request failure as a failed outbound call, and lets it propagate (#67)', async () => {
      const bug = new TypeError('a bug in the service');
      request.mockRejectedValueOnce(bug);

      const err = await fetchOnce();

      expect(err).toBe(bug);
      expect(theSample()).toMatchObject({ counter: PluginActivityCounter.OutboundCall, failed: true });
    });

    it('logs nothing for a call that is not a refusal (#67)', async () => {
      request.mockRejectedValueOnce(new RequestTimeoutError(asked, 5_000));

      await fetchOnce();
      await fetchOnce();

      expect(warn).not.toHaveBeenCalled();
    });
  });
});
