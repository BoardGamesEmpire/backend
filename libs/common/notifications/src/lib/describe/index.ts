import type { NotificationType } from '@bge/database';
import { isI18nMessage, t } from '@bge/i18n';
import type { NotificationPayloadMap } from '../interfaces';
import { EVENT_DESCRIBERS } from './event';
import { GAME_DESCRIBERS } from './game';
import { HOUSEHOLD_DESCRIBERS } from './household';
import type { NotificationDescribers, NotificationDescription } from './notification-description';
import { describeAs } from './notification-description';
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
  ...GAME_DESCRIBERS,
  ...HOUSEHOLD_DESCRIBERS,
  ...SERVER_DESCRIBERS,
};

/** Stands in for a notification that can't be described: a generic title, and nothing to open (#1608). */
export const UNDESCRIBED_NOTIFICATION: NotificationDescription = describeAs(t('notifications.unknown.title'));

/**
 * What a notification says and opens (#1608). Throws when the payload can't be
 * read, or lacks something its message or target needs; the reader catches, and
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
 * True when every arg has a value and every value in the target is a string
 * (#1608). A null or undefined arg would show as that word. Args are looked at
 * as far as `renderI18nMessage` renders them: one level into an arg that is a
 * marker.
 */
function isComplete({ message: { body, title }, target }: NotificationDescription): boolean {
  const args = [title, body].flatMap((marker) => Object.values(marker?.args ?? {}));
  const nestedArgs = args.flatMap((arg) => (isI18nMessage(arg) ? Object.values(arg.args ?? {}) : []));
  const ids: unknown[] = Object.values(target ?? {});

  return (
    [...args, ...nestedArgs].every((arg) => arg !== null && arg !== undefined) &&
    ids.every((id) => typeof id === 'string')
  );
}
