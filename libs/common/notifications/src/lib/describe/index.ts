import type { NotificationType } from '@bge/database';
import { isI18nMessage, t } from '@bge/i18n';
import type { NotificationPayloadMap } from '../interfaces';
import { EVENT_DESCRIBERS } from './event';
import { FRIENDSHIP_DESCRIBERS } from './friendship';
import { GAME_DESCRIBERS } from './game';
import { HOUSEHOLD_DESCRIBERS } from './household';
import type { NotificationDescribers, NotificationDescription } from './notification-description';
import { describeAs } from './notification-description';
import { PLUGIN_DESCRIBERS } from './plugin';
import { SERVER_DESCRIBERS } from './server';

export type {
  NotificationDescribers,
  NotificationDescription,
  NotificationMessage,
  NotificationTarget,
} from './notification-description';

/** What each notification says and opens (#1608). */
export const NOTIFICATION_DESCRIBERS: NotificationDescribers = {
  ...EVENT_DESCRIBERS,
  ...FRIENDSHIP_DESCRIBERS,
  ...GAME_DESCRIBERS,
  ...HOUSEHOLD_DESCRIBERS,
  ...PLUGIN_DESCRIBERS,
  ...SERVER_DESCRIBERS,
};

/** Stands in for a notification that can't be described: a generic title, and nothing to open (#1608). */
export const UNDESCRIBED_NOTIFICATION: NotificationDescription = describeAs(t('notifications.unknown.title'));

/**
 * What a notification says and opens (#1608). Throws when the payload can't be
 * read, or lacks something its message or target needs, or holds it as a value of another kind; the reader catches, and
 * shows {@link UNDESCRIBED_NOTIFICATION} instead.
 */
export function describeNotification<T extends NotificationType>(
  type: T,
  payload: NotificationPayloadMap[T],
): NotificationDescription {
  const description = NOTIFICATION_DESCRIBERS[type](payload);
  if (!isComplete(description)) {
    // The payload is left out: the reader logs this, and it can hold names and addresses.
    throw new TypeError(`A notification of type ${type} has a payload lacking something its message or target needs`);
  }

  return description;
}

/**
 * True when every arg is text, a number or a marker, every arg of a nested
 * marker is text or a number, and every value in the target is one a client can
 * open with (#1608). Anything else, such as null or an object, would show as
 * that word or as `[object Object]`. Args are looked at as far as
 * `renderI18nMessage` renders them: one level into an arg that is a marker.
 */
function isComplete({ message: { body, title }, target }: NotificationDescription): boolean {
  const args = [title, body].flatMap((marker) => Object.values(marker?.args ?? {}));
  const values = args.flatMap((arg) => (isI18nMessage(arg) ? Object.values(arg.args ?? {}) : [arg]));

  return (
    values.every((value) => typeof value === 'string' || typeof value === 'number') &&
    Object.entries(target ?? {}).every(([key, value]) => isTargetValue(key, value))
  );
}

/**
 * Every target value is an id or a kind, and so a string, but for a chat
 * message's place in its chat: a whole number of at least 1, as the first
 * message's is (#1551).
 */
function isTargetValue(key: string, value: unknown): boolean {
  if (key === 'chatMessageSequence') {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1;
  }

  return typeof value === 'string';
}
