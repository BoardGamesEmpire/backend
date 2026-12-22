import type { FakeFetch } from '@boardgamesempire/gateway-driver-contract-testing';
import { createFakeFetch } from '@boardgamesempire/gateway-driver-contract-testing';
import { EXPIRE_THE_TOKEN, expiringTokenFetch } from './expiring-token.js';

const QUERY_URL = 'https://api.igdb.com/v4/games';
const TOKEN_URL = 'https://id.twitch.tv/oauth2/token?client_id=id&client_secret=secret';

/** A context whose call is live until `end()`, after which the server refuses as it does. */
const callContext = () => {
  let ended = false;

  return {
    end: () => {
      ended = true;
    },
    context: {
      config: {
        current: () => ({}),
        unit: () =>
          ended
            ? Promise.reject(
                Object.assign(new Error('The call this request belongs to has ended'), { code: 'PLUGIN_CALL_ENDED' }),
              )
            : Promise.reject(Object.assign(new Error('not served'), { code: 'PLUGIN_UNIT_NOT_SERVED' })),
      },
    },
  };
};

const query = (body: string, token: string) => ({
  method: 'POST' as const,
  headers: { authorization: `Bearer ${token}`, 'client-id': 'id' },
  body,
});

const tokenOf = async (response: Response): Promise<string> =>
  ((await response.json()) as { access_token: string }).access_token;

/** The recorded answers: a token, and each query answered with its own body. */
const recordedAnswers = (): FakeFetch =>
  createFakeFetch(({ url, body }) =>
    url.host === 'id.twitch.tv'
      ? { body: JSON.stringify({ access_token: 'golden-token', expires_in: 3600, token_type: 'bearer' }) }
      : { body: JSON.stringify({ asked: body }) },
  );

// The coordinator e2e's scenario for a token refresh whose starting call
// ends first. It must touch nothing a query without the marker asks for (#1084).
describe('expiringTokenFetch', () => {
  it('answers a query without the marker, and a token request before any marker query, as recorded', async () => {
    const recorded = recordedAnswers();
    const fetch = expiringTokenFetch({ context: callContext().context, recorded });

    await expect(tokenOf(await fetch(TOKEN_URL, { method: 'POST', headers: {} }))).resolves.toBe('golden-token');
    const answer = await fetch(QUERY_URL, query('search "Hollow Knight";', 'golden-token'));

    await expect(answer.json()).resolves.toEqual({ asked: 'search "Hollow Knight";' });
    expect(recorded.requests).toHaveLength(2);
  });

  it('answers 401 to a marker query whose token it did not hand out, and the stand-in search to one it did', async () => {
    const call = callContext();
    const fetch = expiringTokenFetch({ context: call.context, recorded: recordedAnswers(), pollMs: 1 });

    const refused = await fetch(QUERY_URL, query(`search "${EXPIRE_THE_TOKEN}";`, 'golden-token'));
    expect(refused.status).toBe(401);

    // The first token request is held until its call ends, and fails then.
    call.end();
    await expect(fetch(TOKEN_URL, { method: 'POST', headers: {} })).rejects.toMatchObject({
      code: 'PLUGIN_CALL_ENDED',
    });

    const token = await tokenOf(await fetch(TOKEN_URL, { method: 'POST', headers: {} }));
    expect(token).not.toBe('golden-token');

    const answer = await fetch(QUERY_URL, query(`search "${EXPIRE_THE_TOKEN}";`, token));
    await expect(answer.json()).resolves.toEqual({ asked: 'search "Hollow Knight";' });
  });

  it('holds the first token request after a marker query until its call ends, then fails it with PLUGIN_CALL_ENDED', async () => {
    const call = callContext();
    const fetch = expiringTokenFetch({ context: call.context, recorded: recordedAnswers(), pollMs: 5 });

    await fetch(QUERY_URL, query(`search "${EXPIRE_THE_TOKEN}";`, 'golden-token'));

    let settled = false;
    const refreshing = fetch(TOKEN_URL, { method: 'POST', headers: {} }).finally(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);

    call.end();
    await expect(refreshing).rejects.toMatchObject({ code: 'PLUGIN_CALL_ENDED' });
  });

  it('answers every later token request at once, its call live or not', async () => {
    const call = callContext();
    const fetch = expiringTokenFetch({ context: call.context, recorded: recordedAnswers(), pollMs: 1 });

    await fetch(QUERY_URL, query(`search "${EXPIRE_THE_TOKEN}";`, 'golden-token'));
    call.end();
    await fetch(TOKEN_URL, { method: 'POST', headers: {} }).catch(() => undefined);

    await expect(tokenOf(await fetch(TOKEN_URL, { method: 'POST', headers: {} }))).resolves.toBe('scenario-token-1');
    await expect(tokenOf(await fetch(TOKEN_URL, { method: 'POST', headers: {} }))).resolves.toBe('scenario-token-2');
  });

  it('fails the held token request, saying so, when its call never ends', async () => {
    const fetch = expiringTokenFetch({
      context: callContext().context,
      recorded: recordedAnswers(),
      pollMs: 1,
      callEndWaitMs: 20,
    });

    await fetch(QUERY_URL, query(`search "${EXPIRE_THE_TOKEN}";`, 'golden-token'));

    await expect(fetch(TOKEN_URL, { method: 'POST', headers: {} })).rejects.toThrow(
      'The expiring-token scenario held its first token request 20 ms, and the call that made it never ended',
    );
  });
});
