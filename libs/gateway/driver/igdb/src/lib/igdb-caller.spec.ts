import type { DriverLogger } from '@boardgamesempire/gateway-driver-contract';
import type { FakeFetch, FakeFetchReply } from '@boardgamesempire/gateway-driver-contract-testing';
import { createFakeFetch } from '@boardgamesempire/gateway-driver-contract-testing';
import { firstValueFrom } from 'rxjs';
import type { IGDBClient, IgdbRequest } from './client/igdb-client.interface';
import { IgdbHttpError } from './client/igdb-http.error';
import { IgdbQuery } from './client/igdb-query';
import type { IgdbCredentials } from './igdb-caller';
import { IgdbCaller } from './igdb-caller';
import { roomyBudget } from './testing/roomy-budget';
import type { IgdbGame } from './types';

const TOKEN_URL = 'http://127.0.0.1:4010/oauth2/token';
const MOCK_GAMES: IgdbGame[] = [{ id: 1, name: 'Hades' }];

const tokenReply = (accessToken: string): FakeFetchReply => ({
  body: JSON.stringify({ access_token: accessToken, expires_in: 3600, token_type: 'bearer' }),
});

const isTokenRequest = (url: URL) => url.href.startsWith(TOKEN_URL);

describe('IgdbCaller', () => {
  let fetch: FakeFetch;
  let logger: jest.Mocked<DriverLogger>;
  let caller: IgdbCaller;

  const tokenRequests = () => fetch.requests.filter(({ url }) => isTokenRequest(url));

  /** Lets a call make the request it is about to make. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  /** A caller over `fetch`, its first token fetched as the app's boot would. */
  const started = async (
    over: FakeFetch,
    credentials: () => IgdbCredentials = () => ({ clientId: 'test-client-id', clientSecret: 'test-client-secret' }),
  ) => {
    const started = new IgdbCaller({
      budget: roomyBudget(),
      fetch: over,
      credentials,
      tokenUrl: TOKEN_URL,
      logger,
    });
    await started.start();

    return started;
  };

  beforeEach(async () => {
    let issued = 0;
    logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    fetch = createFakeFetch(({ url }) =>
      isTokenRequest(url) ? tokenReply(`token-${++issued}`) : { body: JSON.stringify(MOCK_GAMES) },
    );
    caller = await started(fetch);
  });

  describe('start', () => {
    it('fetches the first token from the configured token URL, with the configured credentials', () => {
      expect(tokenRequests()).toHaveLength(1);
      expect(Object.fromEntries(tokenRequests()[0].url.searchParams)).toEqual({
        client_id: 'test-client-id',
        client_secret: 'test-client-secret',
        grant_type: 'client_credentials',
      });
    });
  });

  describe('call', () => {
    it('executes the provided request function with a client and a signal', async () => {
      const request = makeRequest(MOCK_GAMES);

      await firstValueFrom(caller.call(request));

      expect(request).toHaveBeenCalledWith(expect.any(IgdbQuery), expect.any(AbortSignal));
    });

    it('builds the client with the current access token', async () => {
      await firstValueFrom(caller.call((client, signal) => client.fields('id').request('/games', signal)));

      expect(fetch.requests.at(-1)?.headers['authorization']).toBe('Bearer token-1');
    });

    it('builds a fresh client per call so concurrent requests cannot share builder state', async () => {
      const clientsSeen: IGDBClient[] = [];
      const request: IgdbRequest<IgdbGame[]> = jest.fn(async (client) => {
        clientsSeen.push(client);
        return MOCK_GAMES;
      });

      await Promise.all([firstValueFrom(caller.call(request)), firstValueFrom(caller.call(request))]);

      expect(clientsSeen).toHaveLength(2);
      expect(clientsSeen[0]).not.toBe(clientsSeen[1]);
    });

    it('resolves with the value returned by the request function', async () => {
      await expect(firstValueFrom(caller.call(makeRequest(MOCK_GAMES)))).resolves.toEqual(MOCK_GAMES);
    });

    it('propagates errors other than a 401 or a 429 without refreshing the token or retrying', async () => {
      const request = makeFailingRequest(new IgdbHttpError(500, '/games'));

      await expect(firstValueFrom(caller.call(request))).rejects.toMatchObject({ status: 500 });
      expect(request).toHaveBeenCalledTimes(1);
      expect(tokenRequests()).toHaveLength(1);
    });

    it('aborts the request when unsubscribed (#1082)', async () => {
      let signal: AbortSignal | undefined;

      const subscription = caller
        .call((_client, given) => {
          signal = given;
          return new Promise<never>(() => undefined);
        })
        .subscribe();
      await settle();
      subscription.unsubscribe();

      expect(signal?.aborted).toBe(true);
    });
  });

  describe('call — 401 retry', () => {
    it('refreshes the token on a 401 and retries the request once, with the new token', async () => {
      const tokensSeen: string[] = [];
      const request: IgdbRequest<IgdbGame[]> = jest.fn(async (client, signal) => {
        const answer = await client.fields('id').request<IgdbGame>('/games', signal);
        tokensSeen.push(fetch.requests.at(-1)?.headers['authorization'] ?? '');

        if (tokensSeen.length === 1) {
          throw new IgdbHttpError(401, '/games');
        }

        return answer.data;
      });

      await expect(firstValueFrom(caller.call(request))).resolves.toEqual(MOCK_GAMES);

      expect(tokenRequests()).toHaveLength(2);
      expect(tokensSeen).toEqual(['Bearer token-1', 'Bearer token-2']);
    });

    it('fails if the request fails with 401 again after a refresh, without a second refresh', async () => {
      const request: IgdbRequest<IgdbGame[]> = jest.fn().mockRejectedValue(new IgdbHttpError(401, '/games'));

      await expect(firstValueFrom(caller.call(request))).rejects.toMatchObject({ status: 401 });
      expect(tokenRequests()).toHaveLength(2);
      expect(request).toHaveBeenCalledTimes(2);
    });
  });

  describe('call — credentials read on each use (#1084)', () => {
    const PAIR_A: IgdbCredentials = { clientId: 'a', clientSecret: 'x' };
    const PAIR_B: IgdbCredentials = { clientId: 'b', clientSecret: 'y' };

    const search: IgdbRequest<IgdbGame[]> = async (client, signal) =>
      (await client.fields('id').request<IgdbGame>('/games', signal)).data;

    /**
     * An upstream that holds an app to its own token, as IGDB does: a query
     * whose client id isn't the one its token was issued to answers 401. A
     * token names its client id. A token request for `held` waits for
     * `release`.
     */
    const strictUpstream = (held?: string) => {
      let issued = 0;
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => (release = resolve));

      const upstream = createFakeFetch(async ({ url, headers }) => {
        if (!isTokenRequest(url)) {
          return headers['authorization']?.startsWith(`Bearer ${headers['client-id']}-`)
            ? { body: JSON.stringify(MOCK_GAMES) }
            : { status: 401 };
        }

        const clientId = url.searchParams.get('client_id') ?? '';
        const token = `${clientId}-${++issued}`;

        // The first token is the one the driver starts with, so never held.
        if (clientId === held && issued > 1) {
          await released;
        }

        return tokenReply(token);
      });

      return { upstream, release: () => release() };
    };

    const tokenPairs = (over: FakeFetch) =>
      over.requests
        .filter(({ url }) => isTokenRequest(url))
        .map(({ url }) => ({
          clientId: url.searchParams.get('client_id'),
          clientSecret: url.searchParams.get('client_secret'),
        }));

    const queries = (over: FakeFetch) =>
      over.requests
        .filter(({ url }) => !isTokenRequest(url))
        .map(({ headers }) => [headers['client-id'], headers['authorization']]);

    it('a new pair gets its own token before the next query, which never carries the old one', async () => {
      const { upstream } = strictUpstream();
      let credentials = PAIR_A;
      const rotating = await started(upstream, () => credentials);
      credentials = PAIR_B;

      await expect(firstValueFrom(rotating.call(search))).resolves.toEqual(MOCK_GAMES);
      await expect(firstValueFrom(rotating.call(search))).resolves.toEqual(MOCK_GAMES);

      expect(tokenPairs(upstream)).toEqual([PAIR_A, PAIR_B]);
      expect(queries(upstream)).toEqual([
        ['b', 'Bearer b-2'],
        ['b', 'Bearer b-2'],
      ]);
    });

    it('a new secret for the same client id gets a new token too', async () => {
      const { upstream } = strictUpstream();
      const newSecret: IgdbCredentials = { ...PAIR_A, clientSecret: 'x2' };
      let credentials = PAIR_A;
      const rotating = await started(upstream, () => credentials);
      credentials = newSecret;

      await firstValueFrom(rotating.call(search));

      expect(tokenPairs(upstream)).toEqual([PAIR_A, newSecret]);
      expect(queries(upstream)).toEqual([['a', 'Bearer a-2']]);
    });

    // The getter may build a new object each time, as the plugin's does.
    it('the same pair in a new object keeps its token', async () => {
      const { upstream } = strictUpstream();
      const steady = await started(upstream, () => ({ ...PAIR_A }));

      await firstValueFrom(steady.call(search));

      expect(tokenPairs(upstream)).toEqual([PAIR_A]);
    });

    it("a call under a new pair never waits on the old pair's refresh, whose late token is dropped", async () => {
      const { upstream, release } = strictUpstream('a');
      let credentials = PAIR_A;
      const rotating = await started(upstream, () => credentials);

      // A 401 under pair A starts its refresh, which is held.
      let tries = 0;
      const refused: IgdbRequest<IgdbGame[]> = (client, signal) =>
        ++tries === 1 ? Promise.reject(new IgdbHttpError(401, '/games')) : search(client, signal);
      const waiting = firstValueFrom(rotating.call(refused));
      await settle();

      credentials = PAIR_B;
      await expect(firstValueFrom(rotating.call(search))).resolves.toEqual(MOCK_GAMES);

      // The call that waited on the old pair's refresh answers on the new pair.
      release();
      await expect(waiting).resolves.toEqual(MOCK_GAMES);
      await expect(firstValueFrom(rotating.call(search))).resolves.toEqual(MOCK_GAMES);

      expect(tokenPairs(upstream)).toEqual([PAIR_A, PAIR_A, PAIR_B]);
      expect(queries(upstream)).toEqual([
        ['b', 'Bearer b-3'],
        ['b', 'Bearer b-3'],
        ['b', 'Bearer b-3'],
      ]);
    });

    it("a pair saved during the old pair's refresh gets its own token before the retry", async () => {
      const { upstream, release } = strictUpstream('a');
      let credentials = PAIR_A;
      const rotating = await started(upstream, () => credentials);

      let tries = 0;
      const refused: IgdbRequest<IgdbGame[]> = (client, signal) =>
        ++tries === 1 ? Promise.reject(new IgdbHttpError(401, '/games')) : search(client, signal);
      const waiting = firstValueFrom(rotating.call(refused));
      await settle();

      credentials = PAIR_B;
      release();

      await expect(waiting).resolves.toEqual(MOCK_GAMES);
      expect(queries(upstream)).toEqual([['b', 'Bearer b-3']]);
    });

    // The first token is kept although its pair is already old: that is what
    // tells the first query to fetch another. Without it the query would go
    // out with no token and spend the call's one retry on the 401.
    it('a pair saved while the driver starts gets its own token before the first query', async () => {
      const { upstream } = strictUpstream();
      let credentials = PAIR_A;
      const starting = started(upstream, () => credentials);
      credentials = PAIR_B;
      const rotating = await starting;

      await expect(firstValueFrom(rotating.call(search))).resolves.toEqual(MOCK_GAMES);

      expect(tokenPairs(upstream)).toEqual([PAIR_A, PAIR_B]);
      expect(queries(upstream)).toEqual([['b', 'Bearer b-2']]);
    });
  });

  describe('call — a refresh another call started fails (#1084)', () => {
    /** Token requests answer from `answers` in turn; every other request answers an empty list. */
    const withTokenAnswers = (answers: (() => FakeFetchReply | Promise<FakeFetchReply>)[]) => {
      let asked = 0;

      return createFakeFetch(({ url }) => (isTokenRequest(url) ? answers[asked++]() : { body: '[]' }));
    };

    const callEnded = () => Promise.reject(Object.assign(new Error('call ended'), { code: 'PLUGIN_CALL_ENDED' }));

    // A refresh shared by every call that sees a 401 starts under one of them,
    // and a plugin's fetch refuses once that call has ended. The others are
    // still live and must not fail for it.
    it('a call waiting on a refresh that another call started retries once when that refresh fails (#1084)', async () => {
      const upstream = withTokenAnswers([callEnded, () => tokenReply('token-2')]);
      const waiting = new IgdbCaller({
        budget: roomyBudget(),
        fetch: upstream,
        credentials: () => ({ clientId: 'id', clientSecret: 'secret' }),
        tokenUrl: TOKEN_URL,
        logger,
      });

      const answers = Promise.all([
        firstValueFrom(waiting.call(makeRequest401ThenSuccess<string>('result-a'))),
        firstValueFrom(waiting.call(makeRequest401ThenSuccess<string>('result-b'))),
      ]);

      await expect(answers).resolves.toEqual(['result-a', 'result-b']);
      expect(upstream.requests.filter(({ url }) => isTokenRequest(url))).toHaveLength(2);
      expect(logger.warn).toHaveBeenCalledWith(
        'IGDB access token refresh failed, retrying: Error, code PLUGIN_CALL_ENDED',
      );
    });

    // The refresh starts under call A. A ends before it fails, as a plugin's
    // call does, and B, still live, must be the one that starts the next.
    it('a live call survives the refresh of a call that ended first, which does not retry for itself (#1084)', async () => {
      let refuse: () => void = () => undefined;
      let asked = 0;
      const upstream = createFakeFetch(({ url }) => {
        if (!isTokenRequest(url)) {
          return { body: '[]' };
        }

        return ++asked === 1
          ? new Promise<FakeFetchReply>((_resolve, reject) => {
              refuse = () => reject(Object.assign(new Error('call ended'), { code: 'PLUGIN_CALL_ENDED' }));
            })
          : tokenReply('token-2');
      });
      const racing = new IgdbCaller({
        budget: roomyBudget(),
        fetch: upstream,
        credentials: () => ({ clientId: 'id', clientSecret: 'secret' }),
        tokenUrl: TOKEN_URL,
        logger,
      });
      const requestA = makeRequest401ThenSuccess<string>('result-a');
      const requestB = makeRequest401ThenSuccess<string>('result-b');

      const subscriptionA = racing.call(requestA).subscribe();
      const answerB = firstValueFrom(racing.call(requestB));
      await new Promise((resolve) => setTimeout(resolve, 5));

      subscriptionA.unsubscribe();
      refuse();

      await expect(answerB).resolves.toBe('result-b');
      expect(upstream.requests.filter(({ url }) => isTokenRequest(url))).toHaveLength(2);
      expect(requestA).toHaveBeenCalledTimes(1);
    });

    // The retry refresh is shared too, so it starts under whichever waiting
    // call reaches it first. A ends, then B ends while its retry is in flight;
    // C, still live, must start the next refresh rather than fail with B's.
    it('a live call survives two refreshes in a row that ended with the calls that started them (#1084)', async () => {
      const refusals: (() => void)[] = [];
      let asked = 0;
      const upstream = createFakeFetch(({ url }) => {
        if (!isTokenRequest(url)) {
          return { body: '[]' };
        }

        return ++asked <= 2
          ? new Promise<FakeFetchReply>((_resolve, reject) => {
              refusals.push(() => reject(Object.assign(new Error('call ended'), { code: 'PLUGIN_CALL_ENDED' })));
            })
          : tokenReply('token-3');
      });
      const racing = new IgdbCaller({
        budget: roomyBudget(),
        fetch: upstream,
        credentials: () => ({ clientId: 'id', clientSecret: 'secret' }),
        tokenUrl: TOKEN_URL,
        logger,
      });

      const subscriptionA = racing.call(makeRequest401ThenSuccess<string>('result-a')).subscribe();
      const subscriptionB = racing.call(makeRequest401ThenSuccess<string>('result-b')).subscribe();
      const answerC = firstValueFrom(racing.call(makeRequest401ThenSuccess<string>('result-c')));
      await settle();

      subscriptionA.unsubscribe();
      refusals[0]();
      await settle();

      subscriptionB.unsubscribe();
      refusals[1]();

      await expect(answerC).resolves.toBe('result-c');
      expect(upstream.requests.filter(({ url }) => isTokenRequest(url))).toHaveLength(3);
    });

    // Each refusal for an ended call is another call ending, so the bound is
    // reached only if this call's own refreshes keep being refused.
    it('stops joining refreshes that ended with their call after four, failing with the last (#1084)', async () => {
      const upstream = withTokenAnswers([callEnded, callEnded, callEnded, callEnded, () => tokenReply('never-asked')]);
      const refused = new IgdbCaller({
        budget: roomyBudget(),
        fetch: upstream,
        credentials: () => ({ clientId: 'id', clientSecret: 'secret' }),
        tokenUrl: TOKEN_URL,
        logger,
      });

      await expect(firstValueFrom(refused.call(makeRequest401ThenSuccess<string>('result')))).rejects.toThrow(
        'call ended',
      );
      expect(upstream.requests.filter(({ url }) => isTokenRequest(url))).toHaveLength(4);
    });

    it('a refresh that fails twice fails the call with the second error (#1084)', async () => {
      const upstream = withTokenAnswers([
        () => Promise.reject(new Error('first refusal')),
        () => Promise.reject(new Error('second refusal')),
        () => tokenReply('never-asked'),
      ]);
      const failing = new IgdbCaller({
        budget: roomyBudget(),
        fetch: upstream,
        credentials: () => ({ clientId: 'id', clientSecret: 'secret' }),
        tokenUrl: TOKEN_URL,
        logger,
      });

      await expect(firstValueFrom(failing.call(makeRequest401ThenSuccess<string>('result')))).rejects.toThrow(
        'second refusal',
      );
      expect(upstream.requests.filter(({ url }) => isTokenRequest(url))).toHaveLength(2);
    });
  });

  describe('call — 429 retry', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('waits a second, then retries the request once', async () => {
      const request: IgdbRequest<IgdbGame[]> = jest
        .fn()
        .mockRejectedValueOnce(new IgdbHttpError(429, '/games'))
        .mockResolvedValue(MOCK_GAMES);

      const result$ = firstValueFrom(caller.call(request));

      await jest.advanceTimersByTimeAsync(999);
      expect(request).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);

      await expect(result$).resolves.toEqual(MOCK_GAMES);
      expect(request).toHaveBeenCalledTimes(2);
      expect(tokenRequests()).toHaveLength(1);
    });
  });

  describe('call — concurrent 401 race condition', () => {
    it('issues only one token refresh when concurrent calls both receive 401', async () => {
      let releaseToken: (reply: FakeFetchReply) => void = () => undefined;
      let tokensIssued = 0;
      const held = createFakeFetch(({ url }) => {
        if (!isTokenRequest(url)) {
          return { body: '[]' };
        }

        tokensIssued += 1;
        // The refresh's token is held until both calls have seen their 401.
        return tokensIssued === 1 ? tokenReply('token-1') : new Promise((resolve) => (releaseToken = resolve));
      });
      const racing = await started(held);

      const requestA = makeRequest401ThenSuccess<string>('result-a');
      const requestB = makeRequest401ThenSuccess<string>('result-b');
      const answers = Promise.all([firstValueFrom(racing.call(requestA)), firstValueFrom(racing.call(requestB))]);

      await new Promise((resolve) => setTimeout(resolve, 5));
      releaseToken(tokenReply('token-2'));

      await expect(answers).resolves.toEqual(['result-a', 'result-b']);
      expect(held.requests.filter(({ url }) => isTokenRequest(url))).toHaveLength(2);
    });

    it('clears the refresh mutex after the refresh completes', async () => {
      await firstValueFrom(caller.call(makeRequest401ThenSuccess(MOCK_GAMES)));
      expect(tokenRequests()).toHaveLength(2);

      await firstValueFrom(caller.call(makeRequest401ThenSuccess(MOCK_GAMES)));
      expect(tokenRequests()).toHaveLength(3);
    });
  });
});

function makeRequest<T>(result: T): IgdbRequest<T> {
  return jest.fn().mockResolvedValue(result);
}

function makeFailingRequest(error: Error): IgdbRequest<never> {
  return jest.fn().mockRejectedValue(error);
}

function makeRequest401ThenSuccess<T>(result: T): IgdbRequest<T> {
  return jest.fn().mockRejectedValueOnce(new IgdbHttpError(401, '/games')).mockResolvedValue(result);
}
