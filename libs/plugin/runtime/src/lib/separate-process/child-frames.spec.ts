import type { SafeHttpMethod } from '@bge/secure-http';
import { deserialize, serialize } from 'node:v8';
import { childFrameOf, pluginRequestOf } from './child-frames';
import type { ChildMessage } from './protocol';

/** A frame as it arrives: through the structured clone the fork's `'advanced'` channel uses. */
const arrived = (frame: unknown): unknown => deserialize(serialize(frame));

/**
 * Every method the server's HTTP client sends, typed by that client: one it
 * adds or drops stops compiling here (#1083).
 */
const EVERY_METHOD: Readonly<Record<SafeHttpMethod, true>> = {
  DELETE: true,
  GET: true,
  HEAD: true,
  OPTIONS: true,
  PATCH: true,
  POST: true,
  PUT: true,
};

/**
 * One frame of every kind the child sends, typed by the protocol: a frame
 * whose shape changes there stops compiling here, or stops parsing (#197).
 */
const FRAMES: readonly ChildMessage[] = [
  { t: 'loaded', productKind: 'function' },
  { t: 'loaded', productKind: 'object' },
  { t: 'load-failed', error: { name: 'TypeError', message: 'no factory' } },
  { t: 'next', id: 7, value: { rows: [1, 2] } },
  { t: 'next', id: 7, value: undefined },
  { t: 'error', id: 7, error: { name: 'Error', message: 'unimplemented', code: 12 } },
  { t: 'error', id: 7, error: { name: 'PluginUnitNotServedError', message: 'off', code: 'X', fields: { a: null } } },
  { t: 'complete', id: 7 },
  {
    t: 'request',
    id: 3,
    callId: 7,
    kind: 'http.fetch',
    args: ['https://api.example.com/', { method: 'GET', headers: [['accept', 'text/plain']], body: undefined }],
  },
  { t: 'request', id: 3, callId: null, kind: 'http.abort', args: [] },
  { t: 'request', id: 4, callId: null, kind: 'config.unit', args: [] },
  { t: 'request', id: 5, callId: 7, kind: 'secrets.unit', args: [] },
  { t: 'log', level: 'warn', message: 'careful' },
  { t: 'emit', callId: 7, name: 'plugin.sample.synced', payload: { count: 2 } },
  { t: 'emit', callId: null, name: 'plugin.sample.synced', payload: undefined },
  { t: 'refusal', kind: 'undeclared_emit', callId: 7, event: 'plugin.sample.secret' },
  { t: 'pong', seq: 12 },
  { t: 'disposed' },
];

describe("the frames a plugin's separate process sends the server (#197)", () => {
  it.each(FRAMES.map((frame) => [frame.t, frame] as const))('accepts a %s frame', (_t, frame) => {
    expect(childFrameOf(arrived(frame))).toEqual(frame);
  });

  it.each([
    ['nothing', undefined],
    ['a string', 'loaded'],
    ['a list', [{ t: 'disposed' }]],
    ['a frame of no kind', { id: 1 }],
    ['a kind the protocol has not', { t: 'grant', scope: 'all' }],
    ["a frame of the server's own", { t: 'ping', seq: 1 }],
    ['loaded with another product kind', { t: 'loaded', productKind: 'class' }],
    ['load-failed with no error', { t: 'load-failed' }],
    ['an error that is no description', { t: 'error', id: 1, error: 'boom' }],
    ['an error description with no name', { t: 'error', id: 1, error: { message: 'boom' } }],
    [
      'an error whose code is neither text nor a number',
      { t: 'error', id: 1, error: { name: 'E', message: 'm', code: {} } },
    ],
    ['a call frame with no id', { t: 'complete' }],
    ['a call id that is not a whole number', { t: 'complete', id: 1.5 }],
    ['a call id given as text', { t: 'next', id: '7', value: 1 }],
    ['a next with no value', { t: 'next', id: 7 }],
    ['a request with no arguments', { t: 'request', id: 1, callId: null, kind: 'config.unit' }],
    ['a request with no call', { t: 'request', id: 1, kind: 'config.unit', args: [] }],
    ['a request whose kind is not text', { t: 'request', id: 1, callId: null, kind: 7, args: [] }],
    ['a log at a level the logger has not', { t: 'log', level: 'fatal', message: 'x' }],
    ['a log whose message is not text', { t: 'log', level: 'info', message: { secret: 1 } }],
    ['an emit with no name', { t: 'emit', callId: null, payload: 1 }],
    ['an emit with no payload', { t: 'emit', callId: null, name: 'plugin.sample.synced' }],
    ['a refusal of another kind', { t: 'refusal', kind: 'undeclared_host', callId: null, event: 'x' }],
    ['a refusal that names no event', { t: 'refusal', kind: 'undeclared_emit', callId: null }],
    ['a pong with no sequence number', { t: 'pong' }],
  ])('refuses %s', (_what, frame) => {
    expect(childFrameOf(arrived(frame))).toBeNull();
  });

  it("copies only what a frame declares, so nothing else rides into the server's handling", () => {
    expect(childFrameOf(arrived({ t: 'complete', id: 7, actor: { kind: 'user', userId: 'someone-else' } }))).toEqual({
      t: 'complete',
      id: 7,
    });
  });

  it('never throws, whatever it is given', () => {
    const hostile = new Proxy(
      {},
      {
        get: (): never => {
          throw new Error('trap');
        },
      },
    );

    expect(childFrameOf(hostile)).toBeNull();
  });
});

describe('what a plugin asks the server for (#197)', () => {
  it('reads an http.fetch with its URL and request', () => {
    expect(
      pluginRequestOf({
        kind: 'http.fetch',
        args: ['https://api.example.com/', { method: 'POST', headers: [['content-type', 'text/plain']], body: 'hi' }],
      }),
    ).toEqual({
      kind: 'http.fetch',
      args: ['https://api.example.com/', { method: 'POST', headers: [['content-type', 'text/plain']], body: 'hi' }],
    });
  });

  it('reads an http.fetch that names no method and carries no body', () => {
    const request = pluginRequestOf({
      kind: 'http.fetch',
      args: arrived(['https://api.example.com/', { method: undefined, headers: [], body: undefined }]) as unknown[],
    });

    expect(request).toEqual({ kind: 'http.fetch', args: ['https://api.example.com/', { headers: [] }] });
  });

  // In-process, the method a plugin names reaches the server's HTTP client
  // in capitals, whatever the contract's type says, so the same methods
  // cross from a separate process (#1083, #197).
  it.each(Object.keys(EVERY_METHOD))(
    "reads an http.fetch with the %s method, which the server's HTTP client sends",
    (method) => {
      const request = pluginRequestOf({
        kind: 'http.fetch',
        args: ['https://api.example.com/', { headers: [], method }],
      });

      expect(request).toEqual({ kind: 'http.fetch', args: ['https://api.example.com/', { headers: [], method }] });
    },
  );

  // A JavaScript plugin can write `'post'`; in-process it goes out as POST,
  // so it does from a separate process too (#197).
  it.each([
    ['post', 'POST'],
    ['Patch', 'PATCH'],
  ])("reads an http.fetch with the method '%s' as %s", (method, sent) => {
    const request = pluginRequestOf({
      kind: 'http.fetch',
      args: ['https://api.example.com/', { headers: [], method }],
    });

    expect(request).toEqual({
      kind: 'http.fetch',
      args: ['https://api.example.com/', { headers: [], method: sent }],
    });
  });

  it.each(['http.abort', 'config.unit', 'secrets.unit'])('reads a %s, which carries nothing', (kind) => {
    expect(pluginRequestOf({ kind, args: [] })).toEqual({ kind, args: [] });
  });

  it.each([
    ['a kind the server does not answer', { kind: 'fs.read', args: ['/etc/passwd'] }],
    ['an http.fetch with no request', { kind: 'http.fetch', args: ['https://api.example.com/'] }],
    ['an http.fetch whose URL is not text', { kind: 'http.fetch', args: [{ href: 'x' }, { headers: [] }] }],
    [
      'an http.fetch whose headers are not pairs',
      { kind: 'http.fetch', args: ['https://x/', { headers: { a: 'b' } }] },
    ],
    [
      'an http.fetch with a header of three parts',
      { kind: 'http.fetch', args: ['https://x/', { headers: [['a', 'b', 'c']] }] },
    ],
    [
      'an http.fetch whose header value is not text',
      { kind: 'http.fetch', args: ['https://x/', { headers: [['a', 1]] }] },
    ],
    [
      'an http.fetch whose body is not text',
      { kind: 'http.fetch', args: ['https://x/', { headers: [], body: new Uint8Array(2) }] },
    ],
    [
      "an http.fetch with a method the server's HTTP client has not",
      { kind: 'http.fetch', args: ['https://x/', { headers: [], method: 'TRACE' }] },
    ],
    [
      'an http.fetch whose method is not text',
      { kind: 'http.fetch', args: ['https://x/', { headers: [], method: 7 }] },
    ],
    [
      'an http.fetch whose method is a name every object has',
      { kind: 'http.fetch', args: ['https://x/', { headers: [], method: 'toString' }] },
    ],
    ['an http.fetch with a third argument', { kind: 'http.fetch', args: ['https://x/', { headers: [] }, 'more'] }],
    ['an http.abort that carries something', { kind: 'http.abort', args: [3] }],
    ['a config.unit that names a unit', { kind: 'config.unit', args: [{ scopeType: 'Household', householdId: 'h' }] }],
    ['a secrets.unit that names a unit', { kind: 'secrets.unit', args: ['user-1'] }],
  ])('refuses %s', (_what, request) => {
    expect(pluginRequestOf(request)).toBeNull();
  });
});
