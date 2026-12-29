import { NotificationType } from '@bge/database';
import type { I18nMessage, I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import type { PluginConsentRefPayload, PluginConsentUnitPayload } from '../interfaces';
import type { NotificationDescribers, NotificationDescription, NotificationTarget } from './notification-description';
import { describeAs, unreadableField } from './notification-description';

/** The title keys of a plugin consent type, one per consent scope. */
interface ConsentTitles {
  household: I18nPath;
  user: I18nPath;
}

/** What of a plugin consent notification depends on the consent unit it is about (#1645). */
interface ConsentUnitReading {
  target: NotificationTarget;
  title: (pluginName: string) => I18nMessage;
}

/**
 * The title and the target for the unit a plugin consent notification is
 * about. `consentScope` picks between a household's statement and a user's, so
 * a row without a consent scope this build knows throws rather than be shown as either
 * (#1645). Every plugin consent type words its title the same two ways, so
 * one lookup serves them all.
 */
function consentUnit(
  payload: PluginConsentRefPayload & PluginConsentUnitPayload,
  titles: ConsentTitles,
): ConsentUnitReading {
  const { pluginSlug } = payload;

  switch (payload.consentScope) {
    case 'household': {
      const { householdId, householdName } = payload;

      return {
        target: { kind: 'pluginConsent', pluginSlug, consentScope: 'household', householdId },
        title: (pluginName) => t(titles.household, { pluginName, householdName }),
      };
    }

    case 'user':
      return {
        target: { kind: 'pluginConsent', pluginSlug, consentScope: 'user' },
        title: (pluginName) => t(titles.user, { pluginName }),
      };

    default:
      throw unreadableField('consentScope');
  }
}

const STAGED_TITLES = {
  household: 'notifications.plugin_update_staged.title_household',
  user: 'notifications.plugin_update_staged.title_user',
} as const;

const ACTIVATED_TITLES = {
  household: 'notifications.plugin_update_activated.title_household',
  user: 'notifications.plugin_update_activated.title_user',
} as const;

const REVIEW_PENDING_TITLES = {
  household: 'notifications.plugin_review_pending.title_household',
  user: 'notifications.plugin_review_pending.title_user',
} as const;

/**
 * The describer of a plugin consent type: the unit's title, the type's body
 * with the version, and the consent surface as the target (#1645). The keys
 * stay literals where they are written, so the catalog check finds them.
 */
function consentDescriber(titles: ConsentTitles, bodyKey: I18nPath) {
  return (payload: PluginConsentRefPayload & PluginConsentUnitPayload): NotificationDescription => {
    const { target, title } = consentUnit(payload, titles);

    return describeAs(title(payload.pluginName), { body: t(bodyKey, { version: payload.version }), target });
  };
}

export const PLUGIN_DESCRIBERS = {
  // None of these names a permission: `permissionSlugs` is in the payload, and
  // the consent surface the target opens shows each one in plain language (#1645).
  [NotificationType.PluginReviewPending]: consentDescriber(
    REVIEW_PENDING_TITLES,
    'notifications.plugin_review_pending.body',
  ),
  [NotificationType.PluginSecurityAdvisory]: ({ pluginName, pluginSlug, securityAdvisory, version }) =>
    describeAs(t('notifications.plugin_security_advisory.title', { pluginName }), {
      body: t('notifications.plugin_security_advisory.body', { version, securityAdvisory }),
      target: { kind: 'plugin', pluginSlug },
    }),
  [NotificationType.PluginUpdateActivated]: consentDescriber(
    ACTIVATED_TITLES,
    'notifications.plugin_update_activated.body',
  ),
  [NotificationType.PluginUpdateStaged]: consentDescriber(STAGED_TITLES, 'notifications.plugin_update_staged.body'),
} satisfies Partial<NotificationDescribers>;
