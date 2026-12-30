import type { NotificationType } from '@bge/database';
import type { I18nMessage } from '@bge/i18n';
import type { NotificationPayloadMap } from '../interfaces';

/** What a notification is about, for a client to open (#1608). */
export type NotificationTarget =
  | { gameId: string; kind: 'game' }
  | { kind: 'product'; productId: string }
  | {
      chatMessageId?: string;
      chatMessageSequence?: number;
      eventId: string;
      kind: 'event';
      nominationId?: string;
      occurrenceId?: string;
    }
  | { householdId: string; kind: 'household' }
  | { householdId: string; inviteId: string; kind: 'householdInvites' }
  | { eventId?: string; householdId?: string; inviteId: string; kind: 'receivedInvite' }
  | { batchId: string; kind: 'importBatch' }
  | { gatewayId: string; kind: 'dataGateway' }
  | { kind: 'plugin'; pluginSlug: string }
  | { consentScope: 'household'; householdId: string; kind: 'pluginConsent'; pluginSlug: string }
  | { consentScope: 'user'; kind: 'pluginConsent'; pluginSlug: string }
  | { friendshipId: string; kind: 'friendRequest' }
  | { kind: 'user'; userId: string };

/** What a notification says, in plain text. */
export interface NotificationMessage {
  body?: I18nMessage;
  title: I18nMessage;
}

export interface NotificationDescription {
  message: NotificationMessage;
  target?: NotificationTarget;
}

/** One describer per `NotificationType`: a type without one fails `tsc` (#1608). */
export type NotificationDescribers = {
  [T in NotificationType]: (payload: NotificationPayloadMap[T]) => NotificationDescription;
};

interface DescriptionExtras {
  body?: I18nMessage;
  target?: NotificationTarget;
}

/** Leaves `body` and `target` out, rather than undefined, when there is none (#1608). */
export function describeAs(title: I18nMessage, { body, target }: DescriptionExtras = {}): NotificationDescription {
  return {
    message: { title, ...(body && { body }) },
    ...(target && { target }),
  };
}

/**
 * For a describer to throw when a field that picks between statements is
 * missing, or holds nothing its type allows: whichever statement it fell back
 * to could be false (#1608). It names the field, never what it holds.
 */
export function unreadableField(field: string): TypeError {
  return new TypeError(`A notification's payload has no ${field} its message can be worked out from`);
}

/**
 * The text as it was written, or undefined when there is none to show: null,
 * blank, or a field its row was written without (#1608).
 */
export function present(text: string | null | undefined): string | undefined {
  return text?.trim() ? text : undefined;
}
