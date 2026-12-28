import type { SafeHttpResponse, SecureHttpService } from '@bge/secure-http';
import { OutboundNetworkError, RequestTimeoutError, SsrfRejectionError } from '@bge/secure-http';
import { quoteUntrustedText } from '@boardgamesempire/plugin-analysis';
import { Logger } from '@nestjs/common';
import { PLUGIN_REGISTRY_FETCH_TIMEOUT_MS } from '../registry/plugin-registry.client';
import { PluginAuthorClient } from './plugin-author.client';

const URL_ASKED = 'https://updates.example.test/demo-sink.json?token=secret-token';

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
    await expect(client.ask(URL_ASKED, 'demo-sink')).resolves.toEqual({
      kind: 'read',
      releases: { stable: expect.objectContaining({ version: '1.3.0', tarballUrl: RELEASE.tarballUrl }) },
      unreadable: [],
    });
  });

  // The request says nothing about this server: no version, id or hostname.
  it('sends the address as it is, with no header, query or body of its own', async () => {
    await client.ask(URL_ASKED, 'demo-sink');

    expect(request).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0] as [string, Record<string, unknown>];
    expect(url).toBe(URL_ASKED);
    expect(Object.keys(options).sort()).toEqual(['responseType', 'signal', 'timeoutMs']);
  });

  it.each([
    ['a 404', () => Promise.resolve(answer(404, null))],
    ['a network failure', () => Promise.reject(new OutboundNetworkError(URL_ASKED, new Error('ECONNREFUSED')))],
    ['a timeout', () => Promise.reject(new RequestTimeoutError(URL_ASKED, 1))],
    ['a policy refusal', () => Promise.reject(new SsrfRejectionError('updates.example.test', 'private-range'))],
  ])('reports %s as unreachable, and logs no address', async (_label, respond) => {
    request.mockImplementation(respond);

    await expect(client.ask(URL_ASKED, 'demo-sink')).resolves.toEqual({
      kind: 'failed',
      problem: 'PLUGIN_UPDATE_CHECK_AUTHOR_UNREACHABLE',
    });
    expect(logged()).toContain('demo-sink');
    expect(logged()).not.toContain('secret-token');
    expect(logged()).not.toContain('updates.example.test');
  });

  it('gives up after the one deadline over the whole request', async () => {
    jest.useFakeTimers();
    request.mockReturnValue(new Promise(() => undefined));

    const asked = client.ask(URL_ASKED, 'demo-sink');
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

    await expect(client.ask(URL_ASKED, 'demo-sink')).resolves.toEqual({
      kind: 'failed',
      problem: 'PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED',
    });
    expect(logged()).toContain('demo-sink');
  });

  // So the check can say the answer was only partly readable.
  it('names the release channels whose release it could not read', async () => {
    request.mockResolvedValue(
      answer(200, { stable: RELEASE, beta: { latestVersion: 'soon' }, nightly: RELEASE, dev: 'not a release' }),
    );

    await expect(client.ask(URL_ASKED, 'demo-sink')).resolves.toEqual(
      expect.objectContaining({ kind: 'read', unreadable: ['beta', 'dev'] }),
    );
  });

  it("logs a release it skipped, with the author's text quoted", async () => {
    const channel = 'nightly\nforged log line';
    request.mockResolvedValue(answer(200, { stable: RELEASE, [channel]: RELEASE }));

    await client.ask(URL_ASKED, 'demo-sink');

    expect(logged()).toContain(quoteUntrustedText(channel));
    expect(logged()).not.toContain(channel);
  });

  // A failure of the server's own is not the author's doing.
  it('throws what is not a failed request', async () => {
    request.mockRejectedValue(new TypeError('a defect'));

    await expect(client.ask(URL_ASKED, 'demo-sink')).rejects.toBeInstanceOf(TypeError);
  });
});
