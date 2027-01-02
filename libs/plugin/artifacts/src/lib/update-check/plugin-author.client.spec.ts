import type { SafeHttpRequestOptions, SafeHttpResponse, SecureHttpService } from '@bge/secure-http';
import {
  HostNotAllowedError,
  OutboundNetworkError,
  RedirectToDisallowedTargetError,
  RequestTimeoutError,
  SsrfRejectionError,
} from '@bge/secure-http';
import { quoteUntrustedText } from '@boardgamesempire/plugin-analysis';
import { Logger } from '@nestjs/common';
import { PLUGIN_REGISTRY_FETCH_TIMEOUT_MS } from '../registry/plugin-registry.client';
import { WARN_EACH_LIMIT } from '../util/warn-each';
import { PluginAuthorClient } from './plugin-author.client';

const URL_ASKED = 'https://updates.example.test/acme.demo-sink.json?token=secret-token';

const RELEASE = { latestVersion: '1.3.0', tarballUrl: 'https://example.test/1.3.0.tgz', sha256: 'a'.repeat(64) };

const answer = (status: number, body: unknown): SafeHttpResponse<unknown> =>
  ({ status, body }) as SafeHttpResponse<unknown>;

describe('PluginAuthorClient (#1099)', () => {
  let request: jest.Mock;
  let client: PluginAuthorClient;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    request = jest.fn().mockResolvedValue(answer(200, { channel: 'stable', ...RELEASE }));
    client = new PluginAuthorClient({ request } as unknown as SecureHttpService);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const logged = () => warn.mock.calls.map(([line]) => String(line)).join('\n');

  it('reads the releases the address answers with', async () => {
    await expect(client.ask(URL_ASKED, 'acme.demo-sink')).resolves.toEqual({
      kind: 'read',
      releases: { stable: expect.objectContaining({ version: '1.3.0', tarballUrl: RELEASE.tarballUrl }) },
      unreadable: [],
    });
  });

  // The request says nothing about this server: no version, id or hostname.
  it('sends the address as it is, with no header, query or body of its own', async () => {
    await client.ask(URL_ASKED, 'acme.demo-sink');

    expect(request).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0] as [string, Record<string, unknown>];
    expect(url).toBe(URL_ASKED);
    expect(Object.keys(options).sort()).toEqual(['allowHost', 'responseType', 'signal', 'timeoutMs']);
  });

  // An update that names another host waits for approval, so a redirect can't go there without one.
  it.each([
    [URL_ASKED, 443],
    ['https://updates.example.test:8443/acme.demo-sink.json', 8443],
  ])('lets %s redirect only within its own host and port', async (url, port) => {
    await client.ask(url, 'acme.demo-sink');

    const [, { allowHost }] = request.mock.calls[0] as [string, Required<SafeHttpRequestOptions>];
    expect(allowHost('updates.example.test', port)).toBe(true);
    expect(allowHost('updates.example.test', port + 1)).toBe(false);
    expect(allowHost('tracker.example.test', port)).toBe(false);
  });

  it('reports a redirect to another host as unreachable, and logs no address', async () => {
    const refused = new HostNotAllowedError('tracker.example.test', 443);
    request.mockRejectedValue(
      new RedirectToDisallowedTargetError(URL_ASKED, 'https://tracker.example.test/x', refused),
    );

    await expect(client.ask(URL_ASKED, 'acme.demo-sink')).resolves.toEqual({
      kind: 'failed',
      problem: 'PLUGIN_UPDATE_CHECK_AUTHOR_UNREACHABLE',
    });
    expect(logged()).not.toContain('example.test');
  });

  it.each([
    ['a 404', () => Promise.resolve(answer(404, null))],
    ['a network failure', () => Promise.reject(new OutboundNetworkError(URL_ASKED, new Error('ECONNREFUSED')))],
    ['a timeout', () => Promise.reject(new RequestTimeoutError(URL_ASKED, 1))],
    ['a policy refusal', () => Promise.reject(new SsrfRejectionError('updates.example.test', 'private-range'))],
  ])('reports %s as unreachable, and logs no address', async (_label, respond) => {
    request.mockImplementation(respond);

    await expect(client.ask(URL_ASKED, 'acme.demo-sink')).resolves.toEqual({
      kind: 'failed',
      problem: 'PLUGIN_UPDATE_CHECK_AUTHOR_UNREACHABLE',
    });
    expect(logged()).toContain('acme.demo-sink');
    expect(logged()).not.toContain('secret-token');
    expect(logged()).not.toContain('updates.example.test');
  });

  it('gives up after the one deadline over the whole request', async () => {
    jest.useFakeTimers();
    request.mockReturnValue(new Promise(() => undefined));

    const asked = client.ask(URL_ASKED, 'acme.demo-sink');
    await jest.advanceTimersByTimeAsync(PLUGIN_REGISTRY_FETCH_TIMEOUT_MS);

    await expect(asked).resolves.toEqual({ kind: 'failed', problem: 'PLUGIN_UPDATE_CHECK_AUTHOR_UNREACHABLE' });
  });

  // A captive portal can answer 200 with valid JSON, which is never "up to date".
  it.each([
    ['an unrelated JSON object', { error: 'login' }],
    ['a body that is not JSON', null],
    ['a release with no channel', RELEASE],
  ])('reports %s as malformed', async (_label, body) => {
    request.mockResolvedValue(answer(200, body));

    await expect(client.ask(URL_ASKED, 'acme.demo-sink')).resolves.toEqual({
      kind: 'failed',
      problem: 'PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED',
    });
    expect(logged()).toContain('acme.demo-sink');
  });

  // So the check can say the answer was only partly readable.
  it('names the release channels whose release it could not read', async () => {
    request.mockResolvedValue(
      answer(200, { stable: RELEASE, beta: { latestVersion: 'soon' }, nightly: RELEASE, dev: 'not a release' }),
    );

    await expect(client.ask(URL_ASKED, 'acme.demo-sink')).resolves.toEqual(
      expect.objectContaining({ kind: 'read', unreadable: ['beta', 'dev'] }),
    );
  });

  it("logs a release it skipped, with the author's text quoted", async () => {
    const channel = 'nightly\nforged log line';
    request.mockResolvedValue(answer(200, { stable: RELEASE, [channel]: RELEASE }));

    await client.ask(URL_ASKED, 'acme.demo-sink');

    expect(logged()).toContain(quoteUntrustedText(channel));
    expect(logged()).not.toContain(channel);
  });

  // The author decides how many keys the answer has, and the check can run every hour.
  it('logs a bounded number of lines however many releases it skipped', async () => {
    const junk = Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [`junk-${index}`, 0]));
    request.mockResolvedValue(answer(200, { stable: RELEASE, ...junk }));

    await client.ask(URL_ASKED, 'acme.demo-sink');

    expect(warn).toHaveBeenCalledTimes(WARN_EACH_LIMIT + 1);
    expect(logged()).toContain(`skipped ${5_000 - WARN_EACH_LIMIT} more releases`);
  });

  // A failure of the server's own is not the author's doing.
  it('throws what is not a failed request', async () => {
    request.mockRejectedValue(new TypeError('a defect'));

    await expect(client.ask(URL_ASKED, 'acme.demo-sink')).rejects.toBeInstanceOf(TypeError);
  });
});
