export enum OccurrenceEvents {
  OccurrenceAdded = 'event.occurrence.added',
  OccurrenceUpdated = 'event.occurrence.updated',
  OccurrenceRemoved = 'event.occurrence.removed',
  OccurrenceConfirmed = 'event.occurrence.confirmed',
  OccurrenceDeclined = 'event.occurrence.declined',
  OccurrenceCancelled = 'event.occurrence.cancelled',
  OccurrenceOpened = 'event.occurrence.opened',
  OccurrenceEnded = 'event.occurrence.ended',
  OccurrenceReopened = 'event.occurrence.reopened',
  AvailabilityVoteSubmitted = 'event.occurrence.availability_vote',
  OccurrencePolicyUpdated = 'event.occurrence.policy.updated',
}

/**
 * The most dates an event can have, counting every one of them, cancelled and
 * declined ones too (#1935). Each read of an event carries all of its dates, so
 * without a limit one event could be made as costly to read as anyone liked.
 */
export const EVENT_DATE_LIMIT = 100;

export const OCCURRENCE_LABEL_MAX_LENGTH = 100;

export const OCCURRENCE_LOCATION_MAX_LENGTH = 500;
