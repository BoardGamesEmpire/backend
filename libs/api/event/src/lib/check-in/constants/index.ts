/** The domain events a check-in emits (#1748). Each is audited, and neither notifies anyone. */
export enum CheckInEvents {
  CheckedIn = 'event.check_in.created',
  CheckInUndone = 'event.check_in.removed',
}

/**
 * How long before a date starts an attendee can check themselves in to it
 * while nobody has opened it (#1748). Their check-in opens the date, so this is
 * how early an arrival can start the night. Fixed, not a setting.
 */
export const SELF_CHECK_IN_HOURS_BEFORE_START = 2;
