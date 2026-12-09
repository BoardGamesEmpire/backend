import type { SafeHttpMethod } from '@bge/secure-http';
import { z } from 'zod';

/**
 * Checks what a plugin's separate process sends the server (#197). A frame
 * comes from a process that runs the plugin's code, and a plugin can write
 * to the channel by hand, past the context the child gives it. So every
 * frame is parsed into a new object holding only what its kind declares,
 * and nothing the server does next reads a field it didn't check.
 *
 * The shapes mirror `ChildMessage` in `protocol.ts`; the spec parses one
 * frame of every kind, typed by the protocol, so a shape that changes there
 * fails here. The child's side of the same check is `child/server-frames.ts`,
 * written out by hand because the child bundle carries no schema library.
 */

/** A call's or a request's id. Whole, so one never reads as another's. */
const idSchema = z.int();

/** The call a frame belongs to, or null outside every call. */
const callIdSchema = z.union([idSchema, z.null()]);

const wireErrorSchema = z.object({
  code: z.union([z.string(), z.number()]).optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
  message: z.string(),
  name: z.string(),
});

/**
 * A request as it arrives: what it asks for is read by
 * {@link pluginRequestOf}, once the server knows the request's id and can
 * answer one it refuses.
 */
const requestFrameSchema = z.object({
  args: z.array(z.unknown()),
  callId: callIdSchema,
  id: idSchema,
  kind: z.string(),
  t: z.literal('request'),
});

const childFrameSchema = z.discriminatedUnion('t', [
  z.object({ productKind: z.enum(['function', 'object']), t: z.literal('loaded') }),
  z.object({ error: wireErrorSchema, t: z.literal('load-failed') }),
  z.object({ id: idSchema, t: z.literal('next'), value: z.unknown() }),
  z.object({ error: wireErrorSchema, id: idSchema, t: z.literal('error') }),
  z.object({ id: idSchema, t: z.literal('complete') }),
  requestFrameSchema,
  z.object({ level: z.enum(['debug', 'info', 'warn', 'error']), message: z.string(), t: z.literal('log') }),
  z.object({ callId: callIdSchema, name: z.string(), payload: z.unknown(), t: z.literal('emit') }),
  z.object({ callId: callIdSchema, event: z.string(), kind: z.literal('undeclared_emit'), t: z.literal('refusal') }),
  z.object({ seq: z.number(), t: z.literal('pong') }),
  z.object({ t: z.literal('disposed') }),
]);

/** A frame the child sent, checked. */
export type ChildFrame = z.infer<typeof childFrameSchema>;

/** A `request` frame, before what it asks for is read. */
export type RequestFrame = z.infer<typeof requestFrameSchema>;

/**
 * Every method the server's HTTP client sends (#1083), each named for
 * itself. Typed by that client, so one it adds or drops is a compile error
 * here, and the two execution modes can't come to take different methods.
 */
const HTTP_METHODS = {
  DELETE: 'DELETE',
  GET: 'GET',
  HEAD: 'HEAD',
  OPTIONS: 'OPTIONS',
  PATCH: 'PATCH',
  POST: 'POST',
  PUT: 'PUT',
} as const satisfies { readonly [Method in SafeHttpMethod]: Method };

/**
 * An `http.fetch` request as the child sends it (#1083): the method is one
 * the server's HTTP client sends, or left out; each header is a pair of
 * strings; the body is a string or left out.
 *
 * The plugin contract types the method as GET or POST, but nothing holds a
 * JavaScript plugin to a type: in-process, the method it names reaches the
 * server's HTTP client as given, and that client decides. So the same
 * methods are read here, and a plugin meets no difference between the two
 * execution modes.
 */
const httpFetchInitSchema = z.object({
  body: z.string().optional(),
  headers: z.array(z.tuple([z.string(), z.string()])),
  method: z.enum(HTTP_METHODS).optional(),
});

/** The kinds that carry nothing: a unit is never named, it is the one the call acts for. */
const noArgsSchema = z.tuple([]);

const pluginRequestSchema = z.discriminatedUnion('kind', [
  z.object({ args: z.tuple([z.string(), httpFetchInitSchema]), kind: z.literal('http.fetch') }),
  z.object({ args: noArgsSchema, kind: z.literal('http.abort') }),
  z.object({ args: noArgsSchema, kind: z.literal('config.unit') }),
  z.object({ args: noArgsSchema, kind: z.literal('secrets.unit') }),
]);

/** What a plugin asks the server for, checked. */
export type PluginRequest = z.infer<typeof pluginRequestSchema>;

/** The frame `value` is, or null when it is none of the protocol's. Never throws. */
export function childFrameOf(value: unknown): ChildFrame | null {
  return parsed(childFrameSchema, value);
}

/** What a `request` frame asks for, or null when the server answers no such request. Never throws. */
export function pluginRequestOf(request: Pick<RequestFrame, 'args' | 'kind'>): PluginRequest | null {
  return parsed(pluginRequestSchema, { kind: request.kind, args: request.args });
}

function parsed<Output>(schema: z.ZodType<Output>, value: unknown): Output | null {
  // Reading the value can throw before the schema sees it (a getter, a
  // Proxy's trap); it is refused like any other frame the server can't read.
  try {
    const result = schema.safeParse(value);

    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
