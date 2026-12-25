import { requestPort } from './request-port';

describe('requestPort (#1332)', () => {
  it.each([
    ['http://example.com/', 80],
    ['https://example.com/', 443],
    ['http://example.com:80/', 80],
    ['https://example.com:443/', 443],
    ['http://example.com:443/', 443],
    ['https://[fd00::1]:8443/', 8443],
  ])('%s connects to %i', (url, port) => {
    expect(requestPort(new URL(url))).toBe(port);
  });
});
