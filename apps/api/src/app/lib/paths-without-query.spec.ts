import { buildRequestSerializer } from '@bge/logger';
import { PATHS_WITHOUT_QUERY } from './paths-without-query';

describe('PATHS_WITHOUT_QUERY', () => {
  const serialize = buildRequestSerializer({ pathsWithoutQuery: PATHS_WITHOUT_QUERY });

  // A start the server refuses before reading the link ticket leaves it
  // unspent, so it must not reach the logs (#1049).
  it('keeps the link ticket of an app sign-in start out of the logs', () => {
    const req = serialize({
      id: '1',
      method: 'GET',
      url: '/api/auth/app-sign-in/start?provider=fake&ticket=unspent-ticket&code_challenge=c',
      query: { provider: 'fake', ticket: 'unspent-ticket', code_challenge: 'c' },
      params: {},
      headers: {},
      remoteAddress: '127.0.0.1',
      remotePort: 1,
      raw: {} as never,
    });

    expect(req.url).toBe('/api/auth/app-sign-in/start');
    expect(JSON.stringify(req)).not.toContain('unspent-ticket');
  });
});
