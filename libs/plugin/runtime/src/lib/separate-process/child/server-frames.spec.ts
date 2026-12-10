import type { PluginActorView } from '@boardgamesempire/plugin-contract';
import { deserialize, serialize } from 'node:v8';
import type { ServerMessage, WireResponse } from '../protocol';
import { PROTOCOL_VERSION } from '../protocol';
import { refusedFrameOf, serverMessageOf, wireResponseOf } from './server-frames';

const PLUGIN_ACTOR: PluginActorView = {
  kind: 'plugin',
  pluginId: 'plg_1',
  trigger: { kind: 'apiKey', apiKeyId: 'key_1', userId: 'usr_1' },
  unit: { scopeType: 'Household', householdId: 'hh_1' },
};

/** As the frame arrives over the 'advanced' channel: a structured clone. */
const overTheChannel = (value: unknown): unknown => deserialize(serialize(value));

const EVERY_MESSAGE: ServerMessage[] = [
  {
    t: 'load',
    v: PROTOCOL_VERSION,
    entrypoint: '/plugins/probe/dist/index.js',
    identity: { pluginId: 'plg_1', slug: 'probe' },
    actor: PLUGIN_ACTOR,
    config: { region: 'eu' },
    emits: ['probe.ran'],
    secrets: { token: 't' },
  },
  { t: 'call', id: 1, target: { kind: 'product' }, op: 'invoke', args: [], actor: null },
  { t: 'call', id: 2, target: { kind: 'driver', driverId: 1 }, op: 'searchGames', args: [{}], actor: PLUGIN_ACTOR },
  { t: 'unsubscribe', id: 2 },
  { t: 'snapshot', config: { region: 'us' } },
  { t: 'snapshot', secrets: { token: 'u' } },
  { t: 'reply', id: 3, ok: true, value: { anything: [1, 2] } },
  {
    t: 'reply',
    id: 4,
    ok: false,
    error: { name: 'PluginCallEndedError', message: 'ended', code: 'PLUGIN_CALL_ENDED' },
  },
  { t: 'dispose' },
  { t: 'ping', seq: 9 },
];

describe('serverMessageOf (#197)', () => {
  it.each(EVERY_MESSAGE.map((message) => [message.t, message]))('accepts a %s message', (_tag, message) => {
    expect(serverMessageOf(overTheChannel(message))).toEqual(message);
  });

  it.each([
    ['not an object', 'load'],
    ['an unknown tag', { t: 'grant' }],
    ['a load without an entrypoint', { ...EVERY_MESSAGE[0], entrypoint: undefined }],
    ['a load whose secrets are not strings', { ...EVERY_MESSAGE[0], secrets: { token: 1 } }],
    ['a load without the declared emits', { ...EVERY_MESSAGE[0], emits: undefined }],
    ['a load whose declared emits are not strings', { ...EVERY_MESSAGE[0], emits: ['probe.ran', 7] }],
    ['a call with a string id', { ...EVERY_MESSAGE[1], id: '1' }],
    ['a call to an unknown target', { ...EVERY_MESSAGE[1], target: { kind: 'process' } }],
    ['a call to a driver without an id', { ...EVERY_MESSAGE[1], target: { kind: 'driver' } }],
    ['a call whose args are not a list', { ...EVERY_MESSAGE[1], args: {} }],
    ['a call whose actor is not an actor view', { ...EVERY_MESSAGE[1], actor: { kind: 'root' } }],
    ['a call whose plugin actor has no unit', { ...EVERY_MESSAGE[2], actor: { ...PLUGIN_ACTOR, unit: undefined } }],
    ['a failed reply without an error', { t: 'reply', id: 1, ok: false }],
    [
      'a failed reply whose error code is an object',
      { t: 'reply', id: 1, ok: false, error: { name: 'E', message: 'm', code: {} } },
    ],
    ['a ping without a sequence', { t: 'ping' }],
  ])('refuses %s', (_case, value) => {
    expect(serverMessageOf(overTheChannel(value))).toBeNull();
  });

  it('reads a load of another protocol version as a mismatch, whatever else it carries', () => {
    expect(serverMessageOf({ t: 'load', v: 2, entry: 'renamed' })).toEqual({ t: 'protocol-mismatch', v: 2 });
  });

  it("copies the actor field by field, leaving out what the view doesn't declare, and freezes every level", () => {
    const sent = { ...EVERY_MESSAGE[2], actor: { ...PLUGIN_ACTOR, email: 'leak@example.com' } };

    const message = serverMessageOf(overTheChannel(sent));
    const actor = message?.t === 'call' ? message.actor : undefined;

    expect(actor).toEqual(PLUGIN_ACTOR);
    expect(Object.isFrozen(actor)).toBe(true);
    expect(actor?.kind === 'plugin' && Object.isFrozen(actor.trigger) && Object.isFrozen(actor.unit)).toBe(true);
  });
});

describe('wireResponseOf (#197)', () => {
  const answer: WireResponse = {
    status: 200,
    statusText: 'OK',
    url: 'https://api.example.com/',
    redirected: false,
    headers: [['content-type', 'application/json']],
    setCookie: ['a=1'],
    body: new TextEncoder().encode('{}').buffer,
  };

  it('accepts a WireResponse', () => {
    expect(wireResponseOf(overTheChannel(answer))).toEqual(answer);
  });

  it('accepts a bodiless answer', () => {
    expect(wireResponseOf({ ...answer, body: null })).toEqual({ ...answer, body: null });
  });

  it.each([
    ['a missing status', { ...answer, status: undefined }],
    ['a header that is not a pair of strings', { ...answer, headers: [['x', 1]] }],
    ['a cookie that is not a string', { ...answer, setCookie: [1] }],
    ['a body that is not an ArrayBuffer', { ...answer, body: 'text' }],
  ])('refuses %s', (_case, value) => {
    expect(wireResponseOf(value)).toBeNull();
  });
});

describe('refusedFrameOf (#197)', () => {
  it.each([
    ['a call with a readable id', { t: 'call', id: 3, op: 7 }, { t: 'call', id: 3 }],
    ['a reply with a readable id', { t: 'reply', id: 4, ok: 'maybe' }, { t: 'reply', id: 4 }],
    ['a load', { t: 'load', v: PROTOCOL_VERSION }, { t: 'load' }],
    ['a call whose id is a string', { t: 'call', id: '3' }, null],
    ['a ping, which nothing waits on', { t: 'ping' }, null],
    ['not an object', 'call', null],
  ])('reads %s', (_case, value, expected) => {
    expect(refusedFrameOf(overTheChannel(value))).toEqual(expected);
  });
});
