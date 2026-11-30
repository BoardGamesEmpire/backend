import { z } from 'zod';
import type { HttpResponseLike, RequestDescription } from '../support/wire';
import { envelopeFailure, isRecord } from '../support/wire';

/**
 * Fail-loud parsers for `GET /api/notifications/unread`, the history list
 * `GET /api/notifications` and its `unread/count`, on the pattern
 * `household/household-wire.ts` sets: `supertest` types `response.body` as
 * `any`, so a changed shape would otherwise surface as an assertion against
 * `undefined` that names neither the key nor the change.
 */

export interface UnreadNotificationWire {
  readonly id: string;
  readonly message: NotificationMessageWire;

  /** `null` is a row whose stored payload is a JSON `null`, which the API still lists (#1608). */
  readonly payload: Record<string, unknown> | null;

  readonly target?: NotificationTargetWire;
  readonly type: string;
}

/** What a notification says: its title, and a body when it has one (#1608). */
const notificationMessageWireSchema = z.object({ body: z.string().optional(), title: z.string() }).readonly();

export type NotificationMessageWire = z.infer<typeof notificationMessageWireSchema>;

/**
 * What a notification opens: a `kind` and the ids that kind needs (#1608).
 * Loose, so the ids reach the assertions, which compare the whole target.
 */
const notificationTargetWireSchema = z.looseObject({ kind: z.string() }).readonly();

export type NotificationTargetWire = z.infer<typeof notificationTargetWireSchema>;

const fail = envelopeFailure('apps/api-e2e/src/notification/notification-wire.ts');

/** The row's `message`: an object with a string `title` and, if present, a string `body` (#1608). */
function messageOf(value: unknown, request: RequestDescription, response: HttpResponseLike): NotificationMessageWire {
  const parsed = notificationMessageWireSchema.safeParse(value);
  if (!parsed.success) {
    return fail(
      "one of its entries carried no object 'message' with a string 'title' and, if present, a string 'body' " +
        `(${parsed.error.message})`,
      request,
      response,
    );
  }

  return parsed.data;
}

/** The row's `target`, which is left out when there is nothing to open: an object with a string `kind` (#1608). */
function targetOf(
  value: unknown,
  request: RequestDescription,
  response: HttpResponseLike,
): { readonly target?: NotificationTargetWire } {
  if (value === undefined) {
    return {};
  }

  const parsed = notificationTargetWireSchema.safeParse(value);
  if (!parsed.success) {
    return fail(
      `one of its entries carried a 'target' that is not an object with a string 'kind' (${parsed.error.message})`,
      request,
      response,
    );
  }

  return { target: parsed.data };
}

/**
 * A bare array of `{ id, type, payload, message, target?, read, createdAt }`,
 * newest first. `target` is left out when there is nothing to open (#1608).
 */
export function unreadNotifications(
  response: HttpResponseLike,
  request: RequestDescription,
): readonly UnreadNotificationWire[] {
  if (!Array.isArray(response.body)) {
    return fail('the body is not an array', request, response);
  }

  return response.body.map((entry: unknown) => {
    if (!isRecord(entry)) {
      return fail('one of its entries is not an object', request, response);
    }

    const { id, type, payload } = entry;
    if (typeof id !== 'string' || typeof type !== 'string' || (payload !== null && !isRecord(payload))) {
      return fail(
        "one of its entries carried no string 'id', string 'type' and object-or-null 'payload'",
        request,
        response,
      );
    }

    return {
      id,
      type,
      payload,
      message: messageOf(entry['message'], request, response),
      ...targetOf(entry['target'], request, response),
    };
  });
}

/**
 * One row of `GET /api/notifications`: the unread row's fields, plus whether
 * and when it was read, and when it was written (#1597).
 */
export interface NotificationWire extends UnreadNotificationWire {
  readonly createdAt: string;
  readonly read: boolean;
  readonly readAt: string | null;
}

/** One page of `GET /api/notifications`, its rows and its `pagination` flattened beside them. */
export interface NotificationPageWire {
  readonly hasMore: boolean;
  readonly limit: number;
  readonly nextCursor: string | null;
  readonly notifications: readonly NotificationWire[];
}

/** `{ notifications: [...], pagination: { limit, hasMore, nextCursor } }`, newest first (#1597). */
export function notificationPage(response: HttpResponseLike, request: RequestDescription): NotificationPageWire {
  const body = response.body;
  if (!isRecord(body) || !Array.isArray(body['notifications']) || !isRecord(body['pagination'])) {
    return fail("the body carried no 'notifications' array and 'pagination' object", request, response);
  }

  const { limit, hasMore, nextCursor } = body['pagination'];
  if (
    typeof limit !== 'number' ||
    typeof hasMore !== 'boolean' ||
    (nextCursor !== null && typeof nextCursor !== 'string')
  ) {
    return fail(
      "its pagination carried no number 'limit', boolean 'hasMore' and string-or-null 'nextCursor'",
      request,
      response,
    );
  }

  const notifications = body['notifications'].map((entry: unknown) => {
    if (!isRecord(entry)) {
      return fail('one of its notifications is not an object', request, response);
    }

    const { id, type, payload, read, readAt, createdAt } = entry;
    if (
      typeof id !== 'string' ||
      typeof type !== 'string' ||
      (payload !== null && !isRecord(payload)) ||
      typeof read !== 'boolean' ||
      (readAt !== null && typeof readAt !== 'string') ||
      typeof createdAt !== 'string'
    ) {
      return fail(
        "one of its notifications carried no string 'id', 'type' and 'createdAt', object-or-null 'payload', " +
          "boolean 'read' and string-or-null 'readAt'",
        request,
        response,
      );
    }

    return {
      id,
      type,
      payload,
      read,
      readAt,
      createdAt,
      message: messageOf(entry['message'], request, response),
      ...targetOf(entry['target'], request, response),
    };
  });

  return { notifications, limit, hasMore, nextCursor };
}

/** `{ count }` from `GET /api/notifications/unread/count` (#1597). */
export function unreadCount(response: HttpResponseLike, request: RequestDescription): number {
  const body = response.body;
  if (!isRecord(body) || typeof body['count'] !== 'number') {
    return fail("the body carried no number 'count'", request, response);
  }

  return body['count'];
}
