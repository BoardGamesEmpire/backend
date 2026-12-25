import type { WireError } from './protocol';

/**
 * Errors across the process boundary (#197). A class can't cross: the
 * server's `PluginHttpRequestFailedError` isn't the child's, and the child's
 * isn't the server's. So an error travels as data, and each side rebuilds a
 * plain class of the same `name`. Plugins tell errors apart by `name` and
 * `code`, never `instanceof`, in either execution mode: an in-process
 * plugin's bundled copy of the contract isn't the server's class either.
 *
 * The child bundle imports this module, so it imports nothing but a type.
 */

/**
 * The call a request belongs to has ended, or never existed. The server
 * refuses it rather than run it as the plugin's Server-wide self.
 */
export class PluginCallEndedError extends Error {
  override readonly name = 'PluginCallEndedError';
  readonly code = 'PLUGIN_CALL_ENDED' as const;

  constructor(message = 'The call this request belongs to has ended') {
    super(message);
  }
}

/** The plugin's process already has as many requests in flight as it may. */
export class PluginProcessBusyError extends Error {
  override readonly name = 'PluginProcessBusyError';
  readonly code = 'PLUGIN_PROCESS_BUSY' as const;

  constructor(message = 'The plugin has too many requests in flight') {
    super(message);
  }
}

/** The request a plugin made failed. Mirrors the server's class by `name` and fields; names a host, never a URL (#1083). */
class RebuiltHttpRequestFailedError extends Error {
  override readonly name = 'PluginHttpRequestFailedError';

  constructor(
    readonly slug: string,
    readonly code: string,
    readonly hostname: string | null,
  ) {
    super(
      hostname === null
        ? `Plugin '${slug}' made a request whose URL could not be parsed or names no host (${code})`
        : `Plugin '${slug}': the request to '${hostname}' failed (${code})`,
    );
  }
}

/**
 * A plugin's request went to a host or port that isn't among its outbound
 * domains. Mirrors the server's `PluginOutboundDomainNotDeclaredError` by
 * `name`, `code`, message and fields (#1083, #1332).
 */
class RebuiltOutboundDomainNotDeclaredError extends Error {
  override readonly name = 'PluginOutboundDomainNotDeclaredError';
  readonly code = 'PLUGIN_OUTBOUND_DOMAIN_NOT_DECLARED' as const;

  constructor(
    readonly slug: string,
    readonly hostname: string,
    readonly port: number | null,
  ) {
    const host = port === null ? hostname : `${hostname}:${port}`;
    super(`Plugin '${slug}' may not reach '${host}': it is not one of the plugin's outbound domains`);
  }
}

/** The unit a plugin acted for isn't served. Mirrors the server's class by `name`, `code` and fields (#581). */
class RebuiltUnitNotServedError extends Error {
  override readonly name = 'PluginUnitNotServedError';
  readonly code = 'PLUGIN_UNIT_NOT_SERVED' as const;

  constructor(
    readonly pluginSlug: string,
    readonly scopeType: string | null,
  ) {
    super(
      scopeType === null
        ? `Plugin '${pluginSlug}' has no settings to read: it is not acting for a consent unit of its own`
        : `Plugin '${pluginSlug}' is not served for the ${scopeType} consent unit it is acting for`,
    );
  }
}

/**
 * A plugin emitted a domain event its manifest doesn't declare. Mirrors the
 * server's `PluginEmitNotDeclaredError` by `name`, `code`, message and
 * fields. The child throws it to the plugin instead of sending the emit, so
 * both execution modes refuse it the same way, synchronously (#197, #67).
 */
export class RebuiltEmitNotDeclaredError extends Error {
  override readonly name = 'PluginEmitNotDeclaredError';
  readonly code = 'PLUGIN_EMIT_NOT_DECLARED' as const;

  constructor(
    readonly slug: string,
    readonly eventName: string,
  ) {
    super(`Plugin '${slug}' attempted to emit undeclared event '${eventName}' — declare it in manifest events.emits`);
  }
}

const GENERIC_MESSAGE = 'A non-Error value was thrown';

/**
 * Describes a failure as data. Only a known error carries fields, and only
 * the ones a plugin may see. An unknown error carries its `name`, `message`
 * and `code` and nothing else: no stack, no `cause` and no other property,
 * since any of them can hold a URL or a secret.
 */
export function toWireError(err: unknown): WireError {
  if (typeof err === 'string') {
    return { name: 'Error', message: err };
  }

  // A thrown value is the plugin's, so reading it can run the plugin's code:
  // a getter, or a Proxy trap. Whatever throws there, the failure still
  // crosses, as the generic error (#197).
  try {
    return describeError(err);
  } catch {
    return { name: 'Error', message: GENERIC_MESSAGE };
  }
}

/**
 * Reads each of `name`, `message` and `code` once. An `instanceof Error` test
 * is not enough: an error made in another realm (a DOMException under a test
 * runner's sandbox, an error a plugin's own realm made) must still cross with
 * its name and message, so anything with a string `name` and `message` is one.
 */
function describeError(err: unknown): WireError {
  if (typeof err !== 'object' || err === null) {
    return { name: 'Error', message: GENERIC_MESSAGE };
  }

  const name: unknown = 'name' in err ? err.name : undefined;
  const message: unknown = 'message' in err ? err.message : undefined;

  if (typeof name !== 'string' || typeof message !== 'string') {
    return { name: 'Error', message: GENERIC_MESSAGE };
  }

  const wire: WireError = { name, message };
  // Read through the error, not only its own properties: a DOMException's
  // AbortError carries its code on the prototype (#197).
  const code: unknown = 'code' in err ? err.code : undefined;

  // A number only when finite: the server reads a frame's numbers as finite,
  // so an error carrying NaN would be dropped there, and the call it ends
  // would be left waiting (#197).
  if (typeof code === 'string' || (typeof code === 'number' && Number.isFinite(code))) {
    wire.code = code;
  }

  const fields = fieldsOf(name, err);

  if (fields !== undefined) {
    wire.fields = fields;
  }

  return wire;
}

/** Rebuilds an error from its description. The class is the side's own, never the sender's. */
export function fromWireError(wire: WireError): Error {
  const fields = wire.fields ?? {};

  switch (wire.name) {
    case 'PluginHttpRequestFailedError':
      return new RebuiltHttpRequestFailedError(
        stringOr(fields['slug'], 'unknown'),
        typeof wire.code === 'string' ? wire.code : 'UNKNOWN',
        typeof fields['hostname'] === 'string' ? fields['hostname'] : null,
      );

    case 'PluginOutboundDomainNotDeclaredError':
      return new RebuiltOutboundDomainNotDeclaredError(
        stringOr(fields['slug'], 'unknown'),
        stringOr(fields['hostname'], 'unknown'),
        portOrNull(fields['port']),
      );

    case 'PluginUnitNotServedError':
      return new RebuiltUnitNotServedError(
        stringOr(fields['pluginSlug'], 'unknown'),
        typeof fields['scopeType'] === 'string' ? fields['scopeType'] : null,
      );

    case 'PluginEmitNotDeclaredError':
      return new RebuiltEmitNotDeclaredError(
        stringOr(fields['slug'], 'unknown'),
        stringOr(fields['eventName'], 'unknown'),
      );

    case 'PluginCallEndedError':
      return new PluginCallEndedError(wire.message);

    case 'PluginProcessBusyError':
      return new PluginProcessBusyError(wire.message);

    default: {
      const rebuilt = new Error(wire.message);
      rebuilt.name = wire.name;

      if (wire.code !== undefined) {
        Object.defineProperty(rebuilt, 'code', {
          value: wire.code,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }

      return rebuilt;
    }
  }
}

/**
 * The fields of the errors that have them, picked by name so nothing else
 * rides along. Each is text, a port number, or null where the error's field
 * may be: a plugin can throw an error by one of these names with anything in
 * its fields, and a function there would stop the frame from crossing at all
 * (#197).
 */
function fieldsOf(name: string, err: object): Record<string, string | number | null> | undefined {
  switch (name) {
    case 'PluginHttpRequestFailedError':
      return { slug: readField(err, 'slug', 'unknown'), hostname: readField(err, 'hostname', null) };

    case 'PluginOutboundDomainNotDeclaredError':
      return {
        slug: readField(err, 'slug', 'unknown'),
        hostname: readField(err, 'hostname', 'unknown'),
        port: portOrNull(Reflect.get(err, 'port')),
      };

    case 'PluginUnitNotServedError':
      return { pluginSlug: readField(err, 'pluginSlug', 'unknown'), scopeType: readField(err, 'scopeType', null) };

    case 'PluginEmitNotDeclaredError':
      return { slug: readField(err, 'slug', 'unknown'), eventName: readField(err, 'eventName', 'unknown') };

    default:
      return undefined;
  }
}

/** `source[key]` when it is text, else `fallback`. */
function readField<Fallback extends string | null>(source: object, key: string, fallback: Fallback): string | Fallback {
  const value: unknown = Reflect.get(source, key);

  return typeof value === 'string' ? value : fallback;
}

/** `value` when it is a port number, else null. */
function portOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65_535 ? value : null;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}
