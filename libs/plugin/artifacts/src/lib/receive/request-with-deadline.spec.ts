import type { SecureHttpService } from '@bge/secure-http';
import { OutboundNetworkError } from '@bge/secure-http';
import { OutboundDeadlineError, requestWithDeadline } from './request-with-deadline';

describe('requestWithDeadline (#1097, #1095)', () => {
  const URL_ = 'https://remote.example.test/index.json';
  const DEADLINE_MS = 5_000;

  let http: { request: jest.Mock };
  const send = () =>
    requestWithDeadline(http as unknown as SecureHttpService, URL_, { responseType: 'json' }, DEADLINE_MS);

  beforeEach(() => {
    jest.useFakeTimers();
    http = { request: jest.fn() };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('passes the options on, with the deadline as the per-hop limit and an abort signal', async () => {
    const response = { status: 200, body: {} };
    http.request.mockResolvedValue(response);

    await expect(send()).resolves.toBe(response);

    expect(http.request).toHaveBeenCalledWith(URL_, {
      responseType: 'json',
      timeoutMs: DEADLINE_MS,
      signal: expect.any(AbortSignal),
    });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('gives up at the deadline on a request that ignores the abort signal', async () => {
    http.request.mockReturnValue(new Promise(() => undefined));
    const outcome = expect(send()).rejects.toBeInstanceOf(OutboundDeadlineError);

    await jest.advanceTimersByTimeAsync(DEADLINE_MS);

    await outcome;
    expect(http.request.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('calls what an aborted request threw a missed deadline', async () => {
    http.request.mockImplementation(
      (_url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new OutboundNetworkError(URL_, new Error('aborted'))));
        }),
    );
    const outcome = expect(send()).rejects.toBeInstanceOf(OutboundDeadlineError);

    await jest.advanceTimersByTimeAsync(DEADLINE_MS);

    await outcome;
  });

  it('leaves any other failure as it was', async () => {
    const failure = new OutboundNetworkError(URL_, new Error('ECONNRESET'));
    http.request.mockRejectedValue(failure);

    await expect(send()).rejects.toBe(failure);
    expect(jest.getTimerCount()).toBe(0);
  });
});
