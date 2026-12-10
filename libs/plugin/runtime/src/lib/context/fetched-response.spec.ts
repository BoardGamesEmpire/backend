import type { WireResponse } from '../separate-process/protocol';
import { toResponse, toWireResponse } from './fetched-response';

const bytesOf = (text: string): ArrayBuffer => {
  const bytes = new TextEncoder().encode(text);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

const wire = (overrides: Partial<WireResponse> = {}): WireResponse => ({
  status: 200,
  statusText: 'OK',
  url: 'https://api.example.com/',
  redirected: false,
  headers: [],
  setCookie: [],
  body: null,
  ...overrides,
});

describe('the Response a plugin sees (#1083, #197)', () => {
  it('toResponse(toWireResponse(r)) keeps status 999, statusText, url, redirected and each Set-Cookie exactly once, and clone() keeps them', async () => {
    const cookies = ['a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT', 'b=2'];
    const first = toResponse(
      wire({
        status: 999,
        statusText: 'Request denied ✓',
        url: 'https://api.example.com/v2/games?page=1',
        redirected: true,
        headers: [['x-trace', 't-1']],
        setCookie: cookies,
        body: bytesOf('denied'),
      }),
    );

    const again = toResponse(await toWireResponse(first));

    for (const response of [again, again.clone(), again.clone().clone()]) {
      expect([response.status, response.ok, response.statusText]).toEqual([999, false, 'Request denied ✓']);
      expect([response.url, response.redirected]).toEqual(['https://api.example.com/v2/games?page=1', true]);
      expect(response.headers.getSetCookie()).toEqual(cookies);
      expect(response.headers.get('x-trace')).toBe('t-1');
    }

    expect(await again.clone().text()).toBe('denied');
  });

  it('puts no set-cookie in the wire headers and each cookie in setCookie once', async () => {
    const headers = new Headers({ 'x-trace': 't-1' });
    headers.append('set-cookie', 'a=1');
    headers.append('set-cookie', 'b=2');

    const sent = await toWireResponse(new Response(bytesOf('x'), { headers }));

    expect(sent.headers.map(([name]) => name.toLowerCase())).not.toContain('set-cookie');
    expect(sent.headers).toEqual([['x-trace', 't-1']]);
    expect(sent.setCookie).toEqual(['a=1', 'b=2']);
  });

  it.each([204, 205, 304])('builds a %d without a body, which the constructor would refuse (#1083)', (status) => {
    const response = toResponse(wire({ status, statusText: '', body: bytesOf('') }));

    expect([response.status, response.body]).toEqual([status, null]);
  });

  it('sends a bodiless Response as a null body', async () => {
    const sent = await toWireResponse(toResponse(wire({ status: 204, statusText: '' })));

    expect(sent.body).toBeNull();
  });

  it.each([999, 600, 199])('resolves a status the constructor refuses: %d (#1083)', async (status) => {
    const response = toResponse(wire({ status, body: bytesOf('denied') }));

    expect([response.status, response.ok]).toEqual([status, false]);
    expect(await response.clone().text()).toBe('denied');
  });

  it('survives the structured clone the process channel applies', async () => {
    const { deserialize, serialize } = await import('node:v8');
    const sent = await toWireResponse(new Response(bytesOf('héllo'), { status: 201, statusText: 'Created' }));

    const response = toResponse(deserialize(serialize(sent)));

    expect(await response.text()).toBe('héllo');
    expect([response.status, response.statusText]).toEqual([201, 'Created']);
  });
});
