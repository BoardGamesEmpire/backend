import { NotificationType } from '@bge/database';
import type { I18nMessage, I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import type { NominationOutcomePayload } from '../interfaces';
import { LineupRemovalReason } from '../interfaces';
import type { NotificationDescribers, NotificationDescription } from './notification-description';
import { describeAs, present } from './notification-description';

/** The title says it all for a game someone took out. */
const REMOVAL_BODIES: Readonly<Partial<Record<LineupRemovalReason, I18nPath>>> = {
  [LineupRemovalReason.DateRemoved]: 'notifications.game_removed_from_event.body_date_removed',
  [LineupRemovalReason.NobodyBringing]: 'notifications.game_removed_from_event.body_nobody_bringing',
  [LineupRemovalReason.RemovedFromCollection]: 'notifications.game_removed_from_event.body_removed_from_collection',
  [LineupRemovalReason.SupplierLeft]: 'notifications.game_removed_from_event.body_supplier_left',
} satisfies Record<Exclude<LineupRemovalReason, typeof LineupRemovalReason.TakenOut>, I18nPath>;

/** A game's title, with its subtitle when it has one: two editions can share a title (#1306). */
function gameName(title: string, subtitle: string | null | undefined): I18nMessage | string {
  const shown = present(subtitle);

  return shown ? t('notifications.game_with_subtitle', { title, subtitle: shown }) : title;
}

function describeNominationOutcome(titleKey: I18nPath): (payload: NominationOutcomePayload) => NotificationDescription {
  return ({ eventId, nominatedGameSubtitle, nominatedGameTitle, nominationId }) =>
    describeAs(t(titleKey, { game: gameName(nominatedGameTitle, nominatedGameSubtitle) }), {
      target: { kind: 'event', eventId, nominationId },
    });
}

export const GAME_DESCRIBERS = {
  [NotificationType.ExpansionImported]: ({ gameId, gameTitle }) =>
    describeAs(t('notifications.expansion_imported.title', { gameTitle }), { target: { kind: 'game', gameId } }),

  [NotificationType.GameAddedToEvent]: ({ eventId, eventTitle, nominatedGameSubtitle, nominatedGameTitle }) =>
    describeAs(
      t('notifications.game_added_to_event.title', {
        game: gameName(nominatedGameTitle, nominatedGameSubtitle),
        eventTitle,
      }),
      { target: { kind: 'event', eventId } },
    ),

  [NotificationType.GameImported]: ({ gameId, gameTitle }) =>
    describeAs(t('notifications.game_imported.title', { gameTitle }), { target: { kind: 'game', gameId } }),

  [NotificationType.GameNominated]: ({
    eventId,
    eventTitle,
    nominatedGameSubtitle,
    nominatedGameTitle,
    nominationId,
  }) =>
    describeAs(
      t('notifications.game_nominated.title', {
        game: gameName(nominatedGameTitle, nominatedGameSubtitle),
        eventTitle,
      }),
      { target: { kind: 'event', eventId, nominationId } },
    ),

  [NotificationType.GameNominationApproved]: describeNominationOutcome('notifications.game_nomination_approved.title'),
  [NotificationType.GameNominationFailed]: describeNominationOutcome('notifications.game_nomination_failed.title'),
  [NotificationType.GameNominationPassed]: describeNominationOutcome('notifications.game_nomination_passed.title'),
  [NotificationType.GameNominationQuorumNotMet]: describeNominationOutcome(
    'notifications.game_nomination_quorum_not_met.title',
  ),
  [NotificationType.GameNominationRejected]: describeNominationOutcome('notifications.game_nomination_rejected.title'),

  [NotificationType.GameRemovedFromEvent]: ({ eventId, eventTitle, gameSubtitle, gameTitle, occurrenceId, reason }) => {
    const args = { game: gameName(gameTitle, gameSubtitle), eventTitle };
    // Own keys only: a stored reason may be one this version doesn't know (#1608).
    const bodyKey = Object.hasOwn(REMOVAL_BODIES, reason) ? REMOVAL_BODIES[reason] : undefined;
    // A removed date has nothing left to open, so the link names the event alone (#1310).
    const openDate = occurrenceId && reason !== LineupRemovalReason.DateRemoved;

    return describeAs(
      reason === LineupRemovalReason.TakenOut
        ? t('notifications.game_removed_from_event.title_taken_out', args)
        : t('notifications.game_removed_from_event.title', args),
      {
        body: bodyKey && t(bodyKey),
        target: { kind: 'event', eventId, ...(openDate && { occurrenceId }) },
      },
    );
  },

  [NotificationType.GameShareAwaitingApproval]: ({ gameTitle, householdId, householdName, sharerName }) =>
    describeAs(t('notifications.game_share_awaiting_approval.title', { sharerName, gameTitle, householdName }), {
      target: { kind: 'household', householdId },
    }),

  [NotificationType.GameShareReceived]: ({ gameId, gameTitle, sharerName }) =>
    describeAs(t('notifications.game_share_received.title', { sharerName, gameTitle }), {
      target: { kind: 'game', gameId },
    }),

  [NotificationType.ProductImported]: ({ productId, productTitle }) =>
    describeAs(t('notifications.product_imported.title', { productTitle }), {
      target: { kind: 'product', productId },
    }),

  [NotificationType.WatchedExpansionImported]: ({ baseGameTitle, gameId, gameTitle }) =>
    describeAs(t('notifications.watched_expansion_imported.title', { baseGameTitle, gameTitle }), {
      target: { kind: 'game', gameId },
    }),
} satisfies Partial<NotificationDescribers>;
