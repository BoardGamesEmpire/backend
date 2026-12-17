/** The domain events a check-in emits (#1748). Each is audited, and neither notifies anyone. */
export enum CheckInEvents {
  CheckedIn = 'event.check_in.created',
  CheckInUndone = 'event.check_in.undone',
}
