import type { EventParticipationStatus, EventPolicy, PermissionSlug, Prisma } from '@bge/database';
import { liveEventWhere } from '@bge/database';
import { NOT_REMOVED } from '../constants/not-removed.constant';

/** The event policy's chat controls (#1544). */
export type ChatPolicy = Pick<
  EventPolicy,
  'chatEnabled' | 'chatPostAccess' | 'chatReadAccess' | 'chatSpectatorsMayPost'
>;

/** The permission an event role needs for its attendee to read the event chat (#1543). */
export const CHAT_READ_SLUG = 'read:event_chat_message' satisfies PermissionSlug;

/** The permission an event role needs for its attendee to post in the event chat (#1543). */
export const CHAT_POST_SLUG = 'create:event_chat_message' satisfies PermissionSlug;

/**
 * The permission that makes an event role's attendee moderate the event chat
 * (#1543): removing anyone's message. The catalog gives it to the host,
 * co-host and event moderator.
 */
export const CHAT_MODERATE_SLUG = 'delete:event_chat_message' satisfies PermissionSlug;

/**
 * The permission an event role needs for its attendee to delete their own chat
 * messages (#1543). It stands apart from posting, so an author under a
 * host mute or in a read-only chat can still take back what they wrote (#1545).
 */
export const CHAT_DELETE_OWN_SLUG = 'delete:event_chat_message:own' satisfies PermissionSlug;

/**
 * The permission an event role needs for its attendee to edit their own chat
 * messages (#1543). An edit also needs the right to post (#1545).
 */
export const CHAT_EDIT_OWN_SLUG = 'update:event_chat_message:own' satisfies PermissionSlug;

const CHAT_GRANT_SLUGS: readonly string[] = [
  CHAT_READ_SLUG,
  CHAT_POST_SLUG,
  CHAT_MODERATE_SLUG,
  CHAT_DELETE_OWN_SLUG,
  CHAT_EDIT_OWN_SLUG,
];

/**
 * Which of the chat's permissions an attendee's event role holds (#1543).
 * The two own-message grants are read separately from `moderate`, because a
 * role may hold them without moderating, and the Owner can take either from a
 * role on its own (#772, #1545).
 */
export interface ChatGrants {
  readonly deleteOwn: boolean;
  readonly editOwn: boolean;
  readonly moderate: boolean;
  readonly post: boolean;
  readonly read: boolean;
}

/** The {@link ChatGrants} a role holding `slugs` has (#1543). */
export function chatGrantsOf(slugs: readonly string[]): ChatGrants {
  return {
    read: slugs.includes(CHAT_READ_SLUG),
    post: slugs.includes(CHAT_POST_SLUG),
    moderate: slugs.includes(CHAT_MODERATE_SLUG),
    deleteOwn: slugs.includes(CHAT_DELETE_OWN_SLUG),
    editOwn: slugs.includes(CHAT_EDIT_OWN_SLUG),
  };
}

/**
 * What decides one user's access to one event's event chat (#1543): their
 * attendee row, its RSVP and event role, what that role is granted in the
 * chat, the event's state, the event policy's chat controls, and any host
 * mute on them.
 */
export interface ChatFacts {
  readonly archivedAt: Date | null;
  readonly attendeeId: string;
  readonly cancelledAt: Date | null;

  /** What the event role is granted in the chat; none of it for an attendee with no role row. */
  readonly grants: ChatGrants;

  readonly hostMutedAt: Date | null;
  readonly hostMutedUntil: Date | null;

  /** The event policy's chat controls, or null for an event with no policy row, which reads as the defaults. */
  readonly policy: ChatPolicy | null;

  /**
   * The event role's name, which says whether the attendee is a spectator.
   * Null for an attendee with no role row, which a removal leaves (#551).
   */
  readonly role: string | null;

  readonly status: EventParticipationStatus;
}

/** What {@link toChatFacts} maps: an attendee row's columns and the relations access is decided from. */
export const CHAT_FACTS_SELECT = {
  id: true,
  status: true,
  role: {
    select: {
      role: {
        select: {
          name: true,
          permissions: {
            where: {
              revokedAt: null,
              permission: { is: { slug: { in: [...CHAT_GRANT_SLUGS] }, retiredAt: null, inverted: false } },
            },
            select: { permission: { select: { slug: true } } },
          },
        },
      },
    },
  },
  event: {
    select: {
      cancelledAt: true,
      archivedAt: true,
      policy: {
        select: { chatEnabled: true, chatReadAccess: true, chatPostAccess: true, chatSpectatorsMayPost: true },
      },
    },
  },
  chatState: { select: { hostMutedAt: true, hostMutedUntil: true } },
} as const satisfies Prisma.EventAttendeeSelect;

/**
 * The attendee rows whose event role holds the moderate grant (#1552), read
 * from the same grants {@link CHAT_FACTS_SELECT} reads, so it agrees with
 * `ChatFacts.grants.moderate`: a revoked grant, a retired permission and an
 * inverted one count for nothing. It names no role.
 */
export const CHAT_MODERATOR_WHERE = {
  role: {
    is: {
      role: {
        is: {
          permissions: {
            some: {
              revokedAt: null,
              permission: { is: { slug: CHAT_MODERATE_SLUG, retiredAt: null, inverted: false } },
            },
          },
        },
      },
    },
  },
} as const satisfies Prisma.EventAttendeeWhereInput;

/** An attendee row as {@link CHAT_FACTS_SELECT} reads it. */
type ChatFactsRow = Prisma.EventAttendeeGetPayload<{ select: typeof CHAT_FACTS_SELECT }>;

/**
 * The attendee rows that chat access may be decided from, on any event: none a
 * host has removed (#551), and none while the event isn't live, being
 * soft-deleted or in a soft-deleted household (#992). Stated once, so the read
 * of one user's facts, the read of many users' (`chatReaders`, #1545) and the
 * read of one user's chats across many events (`ChatStandingService`, #1550)
 * leave out the same rows.
 */
export function standingAttendeesWhere(): Prisma.EventAttendeeWhereInput {
  return { ...NOT_REMOVED, event: { is: liveEventWhere() } };
}

/** {@link standingAttendeesWhere}, on one event. */
export function chatAttendeesWhere(eventId: string) {
  return { eventId, ...standingAttendeesWhere() } satisfies Prisma.EventAttendeeWhereInput;
}

/** The {@link ChatFacts} an attendee row gives (#1543). */
export function toChatFacts(row: ChatFactsRow): ChatFacts {
  return {
    attendeeId: row.id,
    status: row.status,
    role: row.role?.role.name ?? null,
    grants: chatGrantsOf(row.role?.role.permissions.map(({ permission }) => permission.slug) ?? []),
    cancelledAt: row.event.cancelledAt,
    archivedAt: row.event.archivedAt,
    policy: row.event.policy,
    hostMutedAt: row.chatState?.hostMutedAt ?? null,
    hostMutedUntil: row.chatState?.hostMutedUntil ?? null,
  };
}

/**
 * Reads {@link ChatFacts} for a user on an event (#1543). Null when the event
 * isn't live, being soft-deleted or in a soft-deleted household (#992), or the
 * user has no attendee row on it that a host has not removed (#551).
 *
 * The role's chat grants are read live, as a vote's are (#759), so access
 * follows a grant the Owner adds to or takes from an event role (#772). A
 * revoked grant, a retired permission and an inverted one confer nothing.
 * A grant's conditions are not read: the catalog's guards hold every chat
 * permission to the conditions it ships with, so the Owner can't narrow one
 * (#1543).
 *
 * The read applies no actor's ability: chat access is decided from these
 * facts alone, so the where is the only filter. It reads the attendee's chat
 * state, never the event's chat messages.
 */
export async function loadChatFacts(
  db: Pick<Prisma.TransactionClient, 'eventAttendee'>,
  userId: string,
  eventId: string,
): Promise<ChatFacts | null> {
  const row = await db.eventAttendee.findFirst({
    where: { userId, ...chatAttendeesWhere(eventId) },
    select: CHAT_FACTS_SELECT,
  });

  return row ? toChatFacts(row) : null;
}
