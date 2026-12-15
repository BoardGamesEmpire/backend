import type { ErrorEnvelope } from '@bge/i18n';
import { ENVELOPE_FIELDS, errorEnvelope } from '@bge/i18n';
import type { WsErrorPayload, WsStructuredErrorPayload } from '@bge/shared';
import { WsErrorEvents } from '@bge/shared';
import { setTimeout } from 'node:timers/promises';
import type { Socket } from 'socket.io';

/**
 * How long a socket whose session is gone stays open before it is
 * disconnected, so the `auth:error` frame is flushed first. Disconnecting
 * sooner meant clients never saw the refusal. A refused connection needs no
 * wait: it is refused before socket.io accepts it, on `connect_error`.
 */
const AUTH_ERROR_FLUSH_MS = 100;

/** The frame an error answers, as the exception host reports it. */
export interface WsFrame {
  readonly data: unknown;
  readonly pattern: string;
}

/**
 * Builds the envelope every WS error goes out in: the HTTP error envelope
 * (#1260), plus the frame it answers. A refused connection answers no frame,
 * so it carries neither `pattern` nor `correlationId`.
 */
export function wsErrorPayload(statusCode: number, message: string | string[], frame?: WsFrame): WsErrorPayload {
  return { ...errorEnvelope(statusCode, message), ...frameFields(frame) };
}

/**
 * An HTTP exception's envelope, as `renderErrorBody` renders it for the HTTP
 * filter, plus the frame it answers, so a structured exception's fields, its
 * `code` among them, read the same on both transports. The frame's `pattern`
 * and `correlationId` always come from the frame, whatever the body said
 * (#1260).
 */
export function wsExceptionPayload(envelope: ErrorEnvelope, frame: WsFrame): WsStructuredErrorPayload {
  const { statusCode, error, message } = envelope;

  return { ...besideEnvelopeAndFrame(envelope), statusCode, error, message, ...frameFields(frame) };
}

/** The fields of an exception body that the envelope and the frame supply. */
const FRAME_FIELDS: ReadonlySet<string> = new Set([...ENVELOPE_FIELDS, 'pattern', 'correlationId']);

function besideEnvelopeAndFrame(fields: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([field]) => !FRAME_FIELDS.has(field)));
}

function frameFields(frame: WsFrame | undefined): Pick<WsErrorPayload, 'pattern' | 'correlationId'> {
  const correlationId = frame && correlationIdOf(frame.data);

  return {
    ...(frame && { pattern: frame.pattern }),
    ...(correlationId !== undefined && { correlationId }),
  };
}

/**
 * What a handshake middleware refuses a connection with. socket.io sends its
 * message, and the envelope as its `data`, to the client's `connect_error`,
 * and the client does not try to connect again on its own.
 *
 * `fields` are a structured exception's other body fields, such as its stable
 * `code`, carried as {@link wsExceptionPayload} carries them on a frame. The
 * envelope's own fields always come from the status and message.
 */
export class WsConnectionRefusal extends Error {
  readonly data: WsStructuredErrorPayload;

  constructor(statusCode: number, message: string, fields: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = WsConnectionRefusal.name;
    this.data = { ...besideEnvelopeAndFrame(fields), ...wsErrorPayload(statusCode, message) };
  }
}

/**
 * Sockets {@link refuseSocket} is closing or has closed. A socket is refused
 * once: a second refusal inside the flush window, such as the live sweep's
 * just after a sign-out closed the socket, would have a screen reader
 * announce the same error twice (#1535).
 */
const refused = new WeakSet<Socket>();

/** Whether {@link refuseSocket} is already closing `client`, or has closed it (#1535). */
export function isRefused(client: Socket): boolean {
  return refused.has(client);
}

/**
 * Tells a connected client why on `auth:error`, then closes the socket: this
 * namespace's socket alone, not the connection under it (#1537). Sockets on
 * other namespaces can share that connection, and each answers to the session
 * it authenticated with, which may still be live. socket.io's client closes
 * the connection itself once no namespace is left on it.
 *
 * Does nothing for a socket it is already refusing, or has refused, whoever
 * asked first (#1535).
 */
export async function refuseSocket(client: Socket, payload: WsErrorPayload): Promise<void> {
  if (refused.has(client)) {
    return;
  }

  refused.add(client);
  client.emit(WsErrorEvents.AuthError, payload);
  await setTimeout(AUTH_ERROR_FLUSH_MS);
  client.disconnect();
}

function correlationIdOf(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) {
    return undefined;
  }

  const correlationId = 'correlationId' in data ? data.correlationId : undefined;
  return typeof correlationId === 'string' ? correlationId : undefined;
}
