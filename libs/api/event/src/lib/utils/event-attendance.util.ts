import type { EventOccurrence, EventParticipationStatus, Prisma } from '@bge/database';
import type { ChatStandingDto } from '../chat/read-position/chat-standing.dto';
import type { LiveFields } from '../occurrence/live-state';
import type { EventPolicyView } from '../policy/policy-view';
import type { EventWithStatus } from './event-status.util';

/**
 * How the acting user attends an event, as an event read serves it (#867): which
 * attendee row is theirs, their RSVP, their role on the event by name, the
 * row's RSVP date, and where they stand in its event chat. `role` is `null` for
 * an attendee with no role row.
 */
export interface EventAttendance {
  readonly attendeeId: string;

  /**
   * The acting user's own read position, unread count and chat mute in the event
   * chat, or `null` when they can't read it, an API key included (#1550, #1551).
   */
  readonly chat: ChatStandingDto | null;

  readonly role: string | null;

  /** When the current answer was given; null exactly when the status is Invited (#1027). */
  readonly rsvpDate: Date | null;

  readonly status: EventParticipationStatus;
}

/** Selects {@link EventAttendanceRow} from an attendee read. */
export const EVENT_ATTENDANCE_SELECT = {
  id: true,
  eventId: true,
  status: true,
  rsvpDate: true,
  role: { select: { role: { select: { name: true } } } },
} as const satisfies Prisma.EventAttendeeSelect;

export type EventAttendanceRow = Prisma.EventAttendeeGetPayload<{ select: typeof EVENT_ATTENDANCE_SELECT }>;

export function toEventAttendance(row: EventAttendanceRow, chat: ChatStandingDto | null): EventAttendance {
  return {
    attendeeId: row.id,
    status: row.status,
    role: row.role?.role.name ?? null,
    rsvpDate: row.rsvpDate,
    chat,
  };
}

/** Builds the where for the acting user's own attendee rows on these events. */
export type OwnAttendeeWhere = (eventIds: readonly string[]) => Prisma.EventAttendeeWhereInput;

/**
 * Reads the request's own standing in each of these events' chats, on the
 * transaction given (#1550): `ChatStandingService.read`. An event with no entry
 * is one whose chat the caller can't read.
 */
export type ReadChatStandings = (
  tx: Prisma.TransactionClient,
  eventIds: readonly string[],
) => Promise<ReadonlyMap<string, ChatStandingDto>>;

/**
 * The acting user's attendance on each of these events, keyed by event id. An
 * event with no entry is one they have no row on, or can't read theirs (#867).
 *
 * This is a top-level read for the ceiling's sake. `ownAttendeeWhere` carries
 * the `EventAttendee` read ceiling, and a deny-all ceiling is enforced only in
 * a top-level `where` (#559), so an `include` or `select` filter on the event
 * read would hand a key with no read on attendees every row it matched. The
 * event detail's embeds moved out for the same reason (#560).
 *
 * `ownAttendeeWhere` is `null` for an actor with no user, and no read is made:
 * `EventAttendee.userId` is nullable, so a where on `userId: null` would match
 * the rows of attendees with no account and hand the actor a stranger's
 * attendance.
 *
 * `readChatStandings` is asked for the events a row was found on, and not at
 * all when none was: no one else has a standing to serve (#1550).
 *
 * Takes the transaction client so the rows, and the unread counts on them,
 * describe the snapshot of the page they join (#372).
 */
export async function readEventAttendance(
  tx: Prisma.TransactionClient,
  eventIds: readonly string[],
  ownAttendeeWhere: OwnAttendeeWhere | null,
  readChatStandings: ReadChatStandings,
): Promise<ReadonlyMap<string, EventAttendance>> {
  if (ownAttendeeWhere === null || eventIds.length === 0) {
    return new Map();
  }

  const rows = await tx.eventAttendee.findMany({
    where: ownAttendeeWhere(eventIds),
    select: EVENT_ATTENDANCE_SELECT,
  });

  if (rows.length === 0) {
    return new Map();
  }

  const standings = await readChatStandings(
    tx,
    rows.map(({ eventId }) => eventId),
  );

  return new Map(rows.map((row) => [row.eventId, toEventAttendance(row, standings.get(row.eventId) ?? null)]));
}

export function withEventAttendance<T extends { id: string }>(
  rows: readonly T[],
  attendance: ReadonlyMap<string, EventAttendance>,
): (T & { attendance: EventAttendance | null })[] {
  return rows.map((row) => ({ ...row, attendance: attendance.get(row.id) ?? null }));
}

/**
 * An event as a list serves it: the row, its status, the acting user's
 * attendance, and the dates, with their live state (#1747), and policy the
 * actor may read, each under its own ceiling (#1026).
 */
export type EventListRow = EventWithStatus & {
  attendance: EventAttendance | null;
  occurrences: (EventOccurrence & LiveFields)[];
  policy: EventPolicyView | null;
};
