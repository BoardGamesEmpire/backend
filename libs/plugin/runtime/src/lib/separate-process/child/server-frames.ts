import type { PluginActorView, PluginUnitView } from '@boardgamesempire/plugin-contract';
import type { CallTarget, ServerMessage, WireError, WireResponse } from '../protocol';
import { PROTOCOL_VERSION } from '../protocol';

/**
 * Checks what the server sends a plugin's separate process (#197). A frame
 * comes from outside the process, so it is read field by field into a new
 * object of the protocol's type, never cast. The child bundle can't carry a
 * schema library (it imports Node built-ins only), so the checks are written
 * out here; each checks every field its type claims.
 *
 * The child bundle imports this module, so it imports nothing but types and
 * the protocol's constant.
 */

export type CallFrame = Extract<ServerMessage, { t: 'call' }>;
export type LoadFrame = Extract<ServerMessage, { t: 'load' }>;
export type ReplyFrame = Extract<ServerMessage, { t: 'reply' }>;
export type SnapshotFrame = Extract<ServerMessage, { t: 'snapshot' }>;

/** A `load` from a server that speaks another protocol version, refused whatever else it carries. */
export interface ProtocolMismatch {
  readonly t: 'protocol-mismatch';
  readonly v: unknown;
}

/** The frame `value` is, or null when it is none of the protocol's. */
export function serverMessageOf(value: unknown): ServerMessage | ProtocolMismatch | null {
  if (!isRecord(value)) {
    return null;
  }

  switch (value['t']) {
    case 'load':
      return loadOf(value);
    case 'call':
      return callOf(value);
    case 'unsubscribe': {
      const { id } = value;

      return isId(id) ? { t: 'unsubscribe', id } : null;
    }

    case 'snapshot':
      return snapshotOf(value);
    case 'reply':
      return replyOf(value);
    case 'dispose':
      return { t: 'dispose' };
    case 'ping': {
      const { seq } = value;

      return typeof seq === 'number' ? { t: 'ping', seq } : null;
    }

    default:
      return null;
  }
}

/**
 * What waits on a frame `serverMessageOf` refused, read from the little of it
 * that can be: a call or a reply by its id, or a load. The child answers
 * that at once, so the server or the plugin isn't left waiting on an answer
 * that would never come (#197).
 */
export type RefusedFrame = { readonly id: number; readonly t: 'call' | 'reply' } | { readonly t: 'load' };

/** What waits on the refused frame `value`, or null when nothing can be read from it. */
export function refusedFrameOf(value: unknown): RefusedFrame | null {
  if (!isRecord(value)) {
    return null;
  }

  const { t, id } = value;

  if (t === 'load') {
    return { t };
  }

  return (t === 'call' || t === 'reply') && isId(id) ? { t, id } : null;
}

/** The fetch answer `value` is, or null when it isn't one. */
export function wireResponseOf(value: unknown): WireResponse | null {
  if (!isRecord(value)) {
    return null;
  }

  const { status, statusText, url, redirected, headers, setCookie, body } = value;

  if (
    typeof status !== 'number' ||
    typeof statusText !== 'string' ||
    typeof url !== 'string' ||
    typeof redirected !== 'boolean' ||
    !Array.isArray(headers) ||
    !headers.every(isHeaderPair) ||
    !Array.isArray(setCookie) ||
    !setCookie.every(isString) ||
    (body !== null && !(body instanceof ArrayBuffer))
  ) {
    return null;
  }

  return { status, statusText, url, redirected, headers, setCookie, body };
}

/** An object keyed by string; a list is not one. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A record whose every value is a string, as plugin secrets are (#581). */
export function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(isString);
}

function loadOf(frame: Record<string, unknown>): LoadFrame | ProtocolMismatch | null {
  const { v, entrypoint, identity, actor, config, emits, secrets } = frame;

  if (v !== PROTOCOL_VERSION) {
    return { t: 'protocol-mismatch', v };
  }

  const pluginId = isRecord(identity) ? identity['pluginId'] : undefined;
  const slug = isRecord(identity) ? identity['slug'] : undefined;
  const actorView = actorViewOf(actor);

  if (
    typeof entrypoint !== 'string' ||
    typeof pluginId !== 'string' ||
    typeof slug !== 'string' ||
    actorView === undefined ||
    !isRecord(config) ||
    !Array.isArray(emits) ||
    !emits.every(isString) ||
    !isStringRecord(secrets)
  ) {
    return null;
  }

  return {
    t: 'load',
    v,
    entrypoint,
    identity: { pluginId, slug },
    actor: actorView,
    config,
    emits: [...emits],
    secrets,
  };
}

function callOf(frame: Record<string, unknown>): CallFrame | null {
  const { id, target, op, args, actor } = frame;
  const callTarget = callTargetOf(target);
  const actorView = actorViewOf(actor);

  if (!isId(id) || callTarget === null || typeof op !== 'string' || !Array.isArray(args) || actorView === undefined) {
    return null;
  }

  return { t: 'call', id, target: callTarget, op, args, actor: actorView };
}

function callTargetOf(value: unknown): CallTarget | null {
  if (!isRecord(value)) {
    return null;
  }

  const { kind, driverId } = value;

  if (kind === 'product') {
    return { kind };
  }

  return kind === 'driver' && isId(driverId) ? { kind, driverId } : null;
}

function snapshotOf(frame: Record<string, unknown>): SnapshotFrame | null {
  const { config, secrets } = frame;

  if ((config !== undefined && !isRecord(config)) || (secrets !== undefined && !isStringRecord(secrets))) {
    return null;
  }

  return {
    t: 'snapshot',
    ...(config === undefined ? {} : { config }),
    ...(secrets === undefined ? {} : { secrets }),
  };
}

function replyOf(frame: Record<string, unknown>): ReplyFrame | null {
  const { id, ok } = frame;

  if (!isId(id)) {
    return null;
  }

  if (ok === true) {
    return { t: 'reply', id, ok, value: frame['value'] };
  }

  const error = ok === false ? wireErrorOf(frame['error']) : null;

  return error === null ? null : { t: 'reply', id, ok: false, error };
}

function wireErrorOf(value: unknown): WireError | null {
  if (!isRecord(value)) {
    return null;
  }

  const { name, message, code, fields } = value;

  if (
    typeof name !== 'string' ||
    typeof message !== 'string' ||
    (code !== undefined && typeof code !== 'string' && typeof code !== 'number') ||
    (fields !== undefined && !isRecord(fields))
  ) {
    return null;
  }

  return {
    name,
    message,
    ...(code === undefined ? {} : { code }),
    ...(fields === undefined ? {} : { fields }),
  };
}

/**
 * The actor the server sent, copied field by field and frozen at every
 * level, as the server's own projection hands one to an in-process plugin
 * (`plugin-actor-view.projection.ts`): a field the view doesn't declare
 * never reaches the plugin, and a plugin can't write into the one it reads.
 * `undefined` when `value` is no actor view.
 */
function actorViewOf(value: unknown): PluginActorView | null | undefined {
  if (value === null) {
    return null;
  }

  if (!isRecord(value)) {
    return undefined;
  }

  const { kind, userId, apiKeyId, reason, system, identifier, pluginId, trigger, unit } = value;

  switch (kind) {
    case 'user':
      return typeof userId === 'string' ? Object.freeze({ kind, userId }) : undefined;
    case 'anonymous':
      return typeof userId === 'string' ? Object.freeze({ kind, userId }) : undefined;
    case 'apiKey':
      return typeof apiKeyId === 'string' && typeof userId === 'string'
        ? Object.freeze({ kind, apiKeyId, userId })
        : undefined;
    case 'system':
      return typeof reason === 'string' ? Object.freeze({ kind, reason }) : undefined;
    case 'external':
      return typeof system === 'string' && typeof identifier === 'string'
        ? Object.freeze({ kind, system, identifier })
        : undefined;
    case 'plugin': {
      const triggerView = actorViewOf(trigger);
      const unitView = unitViewOf(unit);

      return typeof pluginId === 'string' && triggerView !== null && triggerView !== undefined && unitView !== null
        ? Object.freeze({ kind, pluginId, trigger: triggerView, unit: unitView })
        : undefined;
    }

    default:
      return undefined;
  }
}

/** The consent unit the server sent, with exactly the coordinate its scope type takes (#60). */
function unitViewOf(value: unknown): PluginUnitView | null {
  if (!isRecord(value)) {
    return null;
  }

  const { scopeType, householdId, userId } = value;

  switch (scopeType) {
    case 'Server':
      return householdId === undefined && userId === undefined ? Object.freeze({ scopeType }) : null;
    case 'Household':
      return typeof householdId === 'string' && userId === undefined ? Object.freeze({ scopeType, householdId }) : null;
    case 'User':
      return typeof userId === 'string' && householdId === undefined ? Object.freeze({ scopeType, userId }) : null;
    default:
      return null;
  }
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isHeaderPair(value: unknown): value is [string, string] {
  return Array.isArray(value) && value.length === 2 && isString(value[0]) && isString(value[1]);
}
