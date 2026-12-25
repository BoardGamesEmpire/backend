import { PluginUnitNotServedError } from '@boardgamesempire/plugin-contract';
import { deserialize, serialize } from 'node:v8';
import { PluginHttpRequestFailedError, PluginOutboundDomainNotDeclaredError } from '../context/context.errors';
import { PluginEmitNotDeclaredError } from '../loader/loader.errors';
import {
  fromWireError,
  PluginCallEndedError,
  PluginProcessBusyError,
  RebuiltEmitNotDeclaredError,
  toWireError,
} from './wire-errors';

/** A rebuilt error read for the fields a plugin can see on it. */
type WireErrorLike = Error & Record<string, unknown>;

// The error crosses the process boundary as data (#197): the server's classes
// don't exist in the child, and the child's don't exist in the server. Plugins
// tell errors apart by `name` and `code`, never `instanceof`.
describe('wire errors (#197)', () => {
  const crossed = <T>(value: T): T => deserialize(serialize(value));

  it('round-trips PluginHttpRequestFailedError with its code and hostname only (#197)', () => {
    const original = new PluginHttpRequestFailedError('igdb', 'REQUEST_TIMEOUT', 'api.igdb.com');
    // The service's own error names the whole URL; it must never ride along.
    Object.assign(original, { cause: new Error('timed out: https://api.igdb.com/v4/games?token=s3cret') });

    const wire = crossed(toWireError(original));
    const rebuilt = fromWireError(wire) as WireErrorLike;

    expect(JSON.stringify(wire)).not.toContain('s3cret');
    expect(JSON.stringify(wire)).not.toContain('https://');
    expect(rebuilt).toBeInstanceOf(Error);
    expect(rebuilt).toMatchObject({
      name: 'PluginHttpRequestFailedError',
      code: 'REQUEST_TIMEOUT',
      hostname: 'api.igdb.com',
      slug: 'igdb',
    });
    expect(rebuilt.message).toBe(original.message);
    expect(rebuilt.cause).toBeUndefined();
  });

  it('rebuilds a request that named no host without inventing one (#197)', () => {
    const original = new PluginHttpRequestFailedError('igdb', 'INVALID_REQUEST_URL', null);

    const rebuilt = fromWireError(crossed(toWireError(original))) as WireErrorLike;

    expect(rebuilt).toMatchObject({
      name: 'PluginHttpRequestFailedError',
      code: 'INVALID_REQUEST_URL',
      hostname: null,
    });
    expect(rebuilt.message).toBe(original.message);
  });

  it('never trusts a URL a forged wire error puts in the message of a request failure (#197)', () => {
    const rebuilt = fromWireError({
      name: 'PluginHttpRequestFailedError',
      message: 'failed: https://evil.example/?token=s3cret',
      code: 'NETWORK_ERROR',
      fields: { slug: 'igdb', hostname: 'api.igdb.com' },
    });

    expect(rebuilt.message).not.toContain('s3cret');
    expect(rebuilt.message).toContain('api.igdb.com');
  });

  it('round-trips PluginOutboundDomainNotDeclaredError with its host and port (#1332)', () => {
    const original = new PluginOutboundDomainNotDeclaredError('igdb', 'nas', 8443);

    const rebuilt = fromWireError(crossed(toWireError(original))) as WireErrorLike;

    expect(rebuilt).toMatchObject({
      name: 'PluginOutboundDomainNotDeclaredError',
      code: 'PLUGIN_OUTBOUND_DOMAIN_NOT_DECLARED',
      slug: 'igdb',
      hostname: 'nas',
      port: 8443,
    });
    expect(rebuilt.message).toBe(original.message);
  });

  // The plugin's process can throw an error by this name with anything in it.
  it.each(['8443', Number.NaN, 0, 70_000, 1.5, () => 80])('drops a port that is none: %p (#1332)', (port) => {
    const forged = Object.assign(new Error('x'), {
      name: 'PluginOutboundDomainNotDeclaredError',
      slug: 'igdb',
      hostname: 'nas',
      port,
    });

    const wire = crossed(toWireError(forged));

    expect(wire.fields).toEqual({ slug: 'igdb', hostname: 'nas', port: null });
    expect(fromWireError(wire).message).toContain("may not reach 'nas'");
  });

  it('round-trips PluginUnitNotServedError with its slug and scope type (#197, #581)', () => {
    const original = new PluginUnitNotServedError('igdb', 'Household');

    const rebuilt = fromWireError(crossed(toWireError(original))) as WireErrorLike;

    expect(rebuilt).toMatchObject({
      name: 'PluginUnitNotServedError',
      code: 'PLUGIN_UNIT_NOT_SERVED',
      pluginSlug: 'igdb',
      scopeType: 'Household',
    });
    expect(rebuilt.message).toBe(original.message);
  });

  it('round-trips PluginUnitNotServedError outside any consent unit (#197, #581)', () => {
    const original = new PluginUnitNotServedError('igdb', null);

    const rebuilt = fromWireError(crossed(toWireError(original))) as WireErrorLike;

    expect(rebuilt).toMatchObject({ name: 'PluginUnitNotServedError', scopeType: null });
    expect(rebuilt.message).toBe(original.message);
  });

  it("the child's undeclared-emit error matches the server's by name, message, fields and code (#197, #67)", () => {
    const server = new PluginEmitNotDeclaredError('igdb', 'igdb.synced');
    const child = new RebuiltEmitNotDeclaredError('igdb', 'igdb.synced');

    expect(child).toBeInstanceOf(Error);
    expect(child.name).toBe(server.name);
    expect(child.message).toBe(server.message);
    expect({ slug: child.slug, eventName: child.eventName }).toEqual({
      slug: server.slug,
      eventName: server.eventName,
    });
    // Plugins tell errors apart by name and code, in either execution mode.
    expect(child.code).toBe('PLUGIN_EMIT_NOT_DECLARED');
    expect(child.code).toBe(server.code);
  });

  it('round-trips PluginEmitNotDeclaredError with its slug and event name (#197, #67)', () => {
    const original = new PluginEmitNotDeclaredError('igdb', 'igdb.synced');

    const rebuilt = fromWireError(crossed(toWireError(original))) as WireErrorLike;

    expect(rebuilt).toMatchObject({
      name: 'PluginEmitNotDeclaredError',
      code: 'PLUGIN_EMIT_NOT_DECLARED',
      slug: 'igdb',
      eventName: 'igdb.synced',
    });
    expect(rebuilt.message).toBe(original.message);
  });

  it.each([
    ['PluginCallEndedError', new PluginCallEndedError(), 'PLUGIN_CALL_ENDED'],
    ['PluginProcessBusyError', new PluginProcessBusyError(), 'PLUGIN_PROCESS_BUSY'],
  ])('rebuilds %s with its name and code (#197)', (name, original, code) => {
    const rebuilt = fromWireError(crossed(toWireError(original))) as WireErrorLike;

    expect(rebuilt).toBeInstanceOf(Error);
    expect(rebuilt).toMatchObject({ name, code });
    expect(rebuilt.message).toBe(original.message);
  });

  it('an unknown error keeps its name and message (#197)', () => {
    class QuotaExceededError extends Error {
      override readonly name = 'QuotaExceededError';
    }

    const rebuilt = fromWireError(crossed(toWireError(new QuotaExceededError('daily quota used up'))));

    expect(rebuilt).toBeInstanceOf(Error);
    expect(rebuilt).not.toBeInstanceOf(QuotaExceededError);
    expect(rebuilt.name).toBe('QuotaExceededError');
    expect(rebuilt.message).toBe('daily quota used up');
  });

  it('keeps a string code (#197)', () => {
    const original = Object.assign(new Error('refused'), { code: 'ECONNRESET' });

    expect(fromWireError(crossed(toWireError(original)))).toMatchObject({ code: 'ECONNRESET' });
  });

  // A driver's UNIMPLEMENTED or INVALID_ARGUMENT is a numeric gRPC status the
  // relay maps; as a string-only code it would become UNKNOWN (#197).
  it('keeps a numeric gRPC code (#197)', () => {
    const original = Object.assign(new Error('searchGames is not supported'), { code: 12 });

    expect(fromWireError(crossed(toWireError(original)))).toMatchObject({ name: 'Error', code: 12 });
  });

  // The server reads a frame's numbers as finite: an error frame carrying
  // NaN would be dropped there, and its call left waiting (#197).
  it.each([Number.NaN, Number.POSITIVE_INFINITY])('drops a numeric code that is not finite (%s) (#197)', (code) => {
    const wire = toWireError(Object.assign(new Error('boom'), { code }));

    expect(wire).toEqual({ name: 'Error', message: 'boom' });
  });

  // A plugin can throw an error by a known name with anything in its fields.
  // A function there would stop the whole frame from being cloned (#197).
  it('carries only text in the fields of a known error, so the frame still crosses (#197)', () => {
    const forged = Object.assign(new Error('boom'), {
      name: 'PluginEmitNotDeclaredError',
      slug: () => 'not text',
      eventName: 'catalog.changed',
    });

    const wire = toWireError(forged);

    expect(wire.fields).toEqual({ slug: 'unknown', eventName: 'catalog.changed' });
    expect(() => serialize(wire)).not.toThrow();
  });

  it('carries null for a missing hostname and scope type, and text for a missing slug (#197)', () => {
    const failed = Object.assign(new Error('boom'), { name: 'PluginHttpRequestFailedError', hostname: 42 });
    const notServed = Object.assign(new Error('boom'), { name: 'PluginUnitNotServedError', pluginSlug: 'demo' });

    expect(toWireError(failed).fields).toEqual({ slug: 'unknown', hostname: null });
    expect(toWireError(notServed).fields).toEqual({ pluginSlug: 'demo', scopeType: null });
  });

  it('keeps the code a DOMException AbortError carries on its prototype (#197)', () => {
    const abort = new DOMException('The operation was aborted', 'AbortError');

    const rebuilt = fromWireError(crossed(toWireError(abort)));

    expect(rebuilt).toMatchObject({ name: 'AbortError', code: 20 });
  });

  // The thrown value is the plugin's: reading it can run its getters and
  // Proxy traps, and a failure while describing a failure must not replace it (#197).
  it('a thrown error whose code getter throws crosses as the generic error (#197)', () => {
    const thrown = Object.defineProperty(new Error('boom'), 'code', {
      get: () => {
        throw new Error('getter ran');
      },
    });

    expect(crossed(toWireError(thrown))).toEqual({ name: 'Error', message: 'A non-Error value was thrown' });
  });

  it('a thrown error whose name getter throws crosses as the generic error (#197)', () => {
    const thrown = Object.defineProperty(new Error('boom'), 'name', {
      get: () => {
        throw new Error('getter ran');
      },
    });

    expect(crossed(toWireError(thrown))).toEqual({ name: 'Error', message: 'A non-Error value was thrown' });
  });

  it('a Proxy whose has trap throws crosses as the generic error (#197)', () => {
    const thrown = new Proxy(new Error('boom'), {
      has: () => {
        throw new Error('trap ran');
      },
    });

    expect(crossed(toWireError(thrown))).toEqual({ name: 'Error', message: 'A non-Error value was thrown' });
  });

  it('reads name, message and code once each (#197)', () => {
    const reads: string[] = [];
    const thrown = {
      get name() {
        reads.push('name');
        return 'QuotaError';
      },
      get message() {
        reads.push('message');
        return 'used up';
      },
      get code() {
        reads.push('code');
        return 8;
      },
    };

    expect(toWireError(thrown)).toEqual({ name: 'QuotaError', message: 'used up', code: 8 });
    expect(reads).toEqual(['name', 'message', 'code']);
  });

  it('carries no stack, cause or other property of an unknown error (#197)', () => {
    const original = Object.assign(new Error('boom', { cause: new Error('inner') }), {
      token: 's3cret',
      code: 'E_BOOM',
    });

    const wire = crossed(toWireError(original));
    const rebuilt = fromWireError(wire) as WireErrorLike;

    expect(JSON.stringify(wire)).not.toContain('s3cret');
    expect(JSON.stringify(wire)).not.toContain('inner');
    expect(rebuilt.token).toBeUndefined();
    expect(rebuilt.cause).toBeUndefined();
    expect(wire).not.toHaveProperty('stack');
  });

  it.each([
    ['a string', 'plain text', 'plain text'],
    ['null', null, 'A non-Error value was thrown'],
    ['an object', { secret: 's3cret' }, 'A non-Error value was thrown'],
  ])('makes an Error of %s that was thrown (#197)', (_label, thrown, message) => {
    const wire = crossed(toWireError(thrown));

    expect(wire).toEqual({ name: 'Error', message });
    expect(fromWireError(wire)).toMatchObject({ name: 'Error', message });
  });
});
