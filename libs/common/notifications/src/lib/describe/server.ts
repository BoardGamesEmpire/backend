import { NotificationType } from '@bge/database';
import type { I18nMessage, I18nPath } from '@bge/i18n';
import { isI18nMessage, t } from '@bge/i18n';
import type { MailTestResultPayload } from '../interfaces';
import type { NotificationDescribers } from './notification-description';
import { describeAs, present, unreadableField } from './notification-description';

/** Any reason gets a body, including one this build doesn't know (#1608). */
function autoDisabledBody(reason: string): I18nPath {
  switch (reason) {
    case 'repeated_call_failure':
      return 'notifications.data_gateway_auto_disabled.body_call_failure';
    case 'repeated_connection_failure':
      return 'notifications.data_gateway_auto_disabled.body_connection_failure';
    default:
      return 'notifications.data_gateway_auto_disabled.body_failures';
  }
}

const MAIL_TEST_TITLES: Readonly<Record<MailTestResultPayload['outcome'], I18nPath>> = {
  failed: 'notifications.mail_test_result.title_failed',
  sent: 'notifications.mail_test_result.title_sent',
};

const USERNAME_BODIES = new Map<unknown, I18nPath>([
  [true, 'notifications.username_variant_assigned.body_changeable'],
  [false, 'notifications.username_variant_assigned.body_ask_admin'],
]);

/** A message its row stores as a marker. Anything else there has no translation, so it isn't shown (#1608). */
function storedMarker(value: unknown): I18nMessage | undefined {
  return isI18nMessage(value) ? value : undefined;
}

export const SERVER_DESCRIBERS = {
  [NotificationType.AuditUnattributedEvent]: ({ eventName }) =>
    describeAs(t('notifications.audit_unattributed_event.title'), {
      body: t('notifications.audit_unattributed_event.body', { eventName }),
    }),

  // `lastError` is the upstream's own untranslated text, so no message shows it (#1608).
  [NotificationType.DataGatewayAutoDisabled]: ({ gatewayId, gatewayName, reason }) =>
    describeAs(t('notifications.data_gateway_auto_disabled.title', { gatewayName }), {
      body: t(autoDisabledBody(reason)),
      target: { kind: 'dataGateway', gatewayId },
    }),

  [NotificationType.DataGatewayCapabilitiesLost]: ({ gatewayId, gatewayName }) =>
    describeAs(t('notifications.data_gateway_capabilities_lost.title', { gatewayName }), {
      target: { kind: 'dataGateway', gatewayId },
    }),

  [NotificationType.ImportFailed]: ({ batchId, error }) =>
    describeAs(t('notifications.import_failed.title'), {
      body: storedMarker(error),
      target: { kind: 'importBatch', batchId },
    }),

  [NotificationType.MailTestResult]: ({ message, outcome }) => {
    if (!Object.hasOwn(MAIL_TEST_TITLES, outcome)) {
      throw unreadableField('outcome');
    }

    return describeAs(t(MAIL_TEST_TITLES[outcome]), { body: storedMarker(message) });
  },

  [NotificationType.MediaContributionReclaimExpired]: () =>
    describeAs(t('notifications.media_contribution_reclaim_expired.title'), {
      body: t('notifications.media_contribution_reclaim_expired.body'),
    }),

  [NotificationType.MediaContributionRejected]: ({ rejectionReason }) => {
    const reason = present(rejectionReason);

    return describeAs(t('notifications.media_contribution_rejected.title'), {
      body: reason ? t('notifications.media_contribution_rejected.body', { reason }) : undefined,
    });
  },

  [NotificationType.UsernameVariantAssigned]: ({ requestedUsername, username, usernameChangeAllowed }) => {
    const bodyKey = USERNAME_BODIES.get(usernameChangeAllowed);
    if (bodyKey === undefined) {
      throw unreadableField('usernameChangeAllowed');
    }

    return describeAs(t('notifications.username_variant_assigned.title', { username, requestedUsername }), {
      body: t(bodyKey),
    });
  },
} satisfies Partial<NotificationDescribers>;
