import { originHeader } from './origin.js';

describe('originHeader (#285)', () => {
  it.each(['http://127.0.0.1:4100', 'http://127.0.0.1:4100/'])('names the origin of %s, with no slash', (baseUrl) => {
    // The server compares origins, and an origin has no path, so a slash left
    // on the end would match nothing in its trusted list.
    expect(originHeader(baseUrl)).toEqual({ Origin: 'http://127.0.0.1:4100' });
  });
});
