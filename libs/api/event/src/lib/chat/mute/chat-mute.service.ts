import type { Actor } from '@bge/actor-context';
import { emitAfterCommit } from '@bge/actor-context';
import { DatabaseService, Prisma } from '@bge/database';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { isHostMuted } from '../chat-access';
import type { ChatFacts } from '../chat-facts';
import { CHAT_FACTS_SELECT, CHAT_MODERATOR_WHERE, chatAttendeesWhere, toChatFacts } from '../chat-facts';
import { lockChatReader } from '../chat-lock';
import type { ChatUserRow } from '../chat-message.view';
import { CHAT_USER_SELECT, toChatAuthor } from '../chat-message.view';
import type { ChatReader } from '../chat-refusals';
import {
  chatAttendeeNotFound,
  chatAttendeeNotMutable,
  chatMuteEndPast,
  chatMuteNotAllowed,
  requireChatReader,
} from '../chat-refusals';
import type { ChatHostMuteSnapshot } from '../events/chat.events';
import { ChatHostMutedEvent, ChatHostUnmutedEvent } from '../events/chat.events';
import type { ChatMuteDto } from './dto/chat-mute.dto';
import type { MuteAttendeeDto } from './dto/mute-attendee.dto';

/** What a host mute's routes read of the attendee it is set on, as the chat's facts and the user are read. */
const MUTE_TARGET_SELECT = {
  ...CHAT_FACTS_SELECT,
  userId: true,
  user: { select: CHAT_USER_SELECT },
} as const satisfies Prisma.EventAttendeeSelect;

/** An attendee a host mute may be set on, or lifted from. */
interface MuteTarget {
  readonly facts: ChatFacts;
  readonly user: ChatUserRow;
  readonly userId: string;
}

/** A host mute as the chat state holds it: both columns null for none. */
interface HostMute {
  readonly hostMutedAt: Date | null;
  readonly hostMutedUntil: Date | null;
}

const NO_HOST_MUTE: HostMute = { hostMutedAt: null, hostMutedUntil: null };

/** What a write under the locks did: what it changed, and what to announce of it. */
interface MuteWrite {
  readonly after: ChatHostMuteSnapshot;
  readonly before: ChatHostMuteSnapshot;

  /** False where the write found the host mute as it was asked for and left it. */
  readonly changed: boolean;

  readonly mutedAt: Date;
  readonly mutedUntil: Date | null;
  readonly user: ChatUserRow;
}

/** What an unmute did. */
interface UnmuteWrite {
  readonly after: ChatHostMuteSnapshot;
  readonly before: ChatHostMuteSnapshot;

  /** False where there was no host mute holding to lift. */
  readonly changed: boolean;
}

/**
 * The host mute: a host, co-host or event moderator stopping an attendee from
 * posting in an event chat, and lifting it (#1552). The host mute itself is stored
 * on the attendee's chat state, and `chatAccess` enforces it on a send and an
 * edit.
 *
 * Only who moderates the chat may use any of it, and that is `chatAccess`'s
 * answer, never a role's name, nor a permission check on the route (ADR 0009).
 * Nobody who moderates can be given a host mute, or have one lifted, the caller
 * least of all.
 *
 * A write is made in three steps, in this order, because the order decides
 * whether two attendees who moderate the chat can deadlock (#1552):
 * 1. On the plain client, with no lock, the caller's access and the target's
 *    facts are read, and whatever can be refused is refused. Two attendees who moderate
 *    the chat and give each other a host mute are both refused here, each answering 409
 *    without locking its own row and then waiting for the other's. The read
 *    holds no lock, so it can't see a grant that changes after it: if a role
 *    gains the moderate grant between both callers' reads and their
 *    locks, the two can still wait on each other, and one ends as a
 *    retryable 409 `TRANSACTION_DEADLOCK`.
 * 2. In the transaction, `lockChatReader` takes the caller's locks, then the
 *    target's attendee row `FOR NO KEY UPDATE`, and both are judged again from
 *    what is read under them. The target's row makes the write take turns with
 *    that attendee's own send, as `lockChatReader`'s doc asks: a send under way
 *    finishes before the host mute commits, and a send that follows is refused
 *    by it. It also takes turns with a host removing them. The order is
 *    stated on `shareLiveEvent`.
 * 3. After the commit, the write is announced, for the audit log and the chat's
 *    live topic. A write that changed nothing announces nothing.
 *
 * Nothing here logs or announces a message's text, and a host mute has none.
 */
@Injectable()
export class ChatMuteService {
  private readonly logger = new Logger(ChatMuteService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * The host mutes that hold now, newest first, for someone who moderates the
   * chat. Not paged: an event's attendees bound it. A host mute that has
   * ended, one on an attendee a host has removed and one on an event that
   * isn't live are left out, as is one whose account is gone.
   *
   * One on an attendee whose event role now holds the moderate grant is left
   * out too, read from the grants as `chatAccess` reads them. Lifting a host
   * mute from someone who moderates answers 409, so no two attendees who
   * moderate the chat lock each other's rows, and the list offers only what can be lifted. It shows
   * again once the grant goes.
   */
  async list(actor: Actor | null, eventId: string): Promise<ChatMuteDto[]> {
    assertModerates(await requireChatReader(this.db, actor, eventId));

    const now = new Date();
    const states = await this.db.eventChatState.findMany({
      where: {
        hostMutedAt: { not: null },
        OR: [{ hostMutedUntil: null }, { hostMutedUntil: { gt: now } }],
        attendee: { is: { userId: { not: null }, ...chatAttendeesWhere(eventId), NOT: CHAT_MODERATOR_WHERE } },
      },
      select: {
        attendeeId: true,
        hostMutedAt: true,
        hostMutedUntil: true,
        attendee: { select: { user: { select: CHAT_USER_SELECT } } },
      },
      orderBy: [{ hostMutedAt: 'desc' }, { id: 'desc' }],
    });

    // The read keeps only rows with a user and a start. The types don't know.
    return states.flatMap(({ attendeeId, attendee, hostMutedAt, hostMutedUntil }) =>
      attendee.user === null || hostMutedAt === null
        ? []
        : [{ attendeeId, mutedAt: hostMutedAt, mutedUntil: hostMutedUntil, user: toChatAuthor(attendee.user) }],
    );
  }

  /**
   * Puts the attendee under a host mute that ends at `dto.until`, or holds
   * until it is lifted, and answers it. Refused, in this order: 403 for a
   * caller who doesn't moderate, 404 for an attendee who isn't on the event, a
   * removed one or a guest with no account, 409 for one who moderates, and 400
   * for an end that isn't ahead.
   *
   * It works with the chat off and in a cancelled or archived event, as the
   * caller's reading does.
   *
   * The same end for a host mute that holds writes nothing and announces
   * nothing. A new end changes only the end: the host mute keeps when it was
   * set. A host mute that has ended is no host mute, so a new one sets a new
   * start.
   */
  async mute(actor: Actor | null, eventId: string, attendeeId: string, dto: MuteAttendeeDto): Promise<ChatMuteDto> {
    const initiatedAt = new Date();
    assertModerates(await requireChatReader(this.db, actor, eventId));
    await readTarget(this.db, eventId, attendeeId);

    const until = endOf(dto.until);
    assertEndIsAhead(until, initiatedAt);

    const written = await this.db.$transaction((tx) => setHostMute(tx, actor, eventId, attendeeId, until));

    if (written.changed) {
      this.announce(
        ChatHostMutedEvent.eventName,
        new ChatHostMutedEvent(written.before, written.after, initiatedAt),
        attendeeId,
      );
    }

    return {
      attendeeId,
      mutedAt: written.mutedAt,
      mutedUntil: written.mutedUntil,
      user: toChatAuthor(written.user),
    };
  }

  /**
   * Lifts the attendee's host mute. An attendee with none, or one that has
   * ended, answers as one lifted, and nothing is written or announced. It is
   * refused as {@link mute} is, bar the end.
   */
  async unmute(actor: Actor | null, eventId: string, attendeeId: string): Promise<void> {
    const initiatedAt = new Date();
    assertModerates(await requireChatReader(this.db, actor, eventId));
    await readTarget(this.db, eventId, attendeeId);

    const lifted = await this.db.$transaction((tx) => liftHostMute(tx, actor, eventId, attendeeId));

    if (lifted.changed) {
      this.announce(
        ChatHostUnmutedEvent.eventName,
        new ChatHostUnmutedEvent(lifted.before, lifted.after, initiatedAt),
        attendeeId,
      );
    }
  }

  /** Emits a host mute's domain event for a change that has committed (#245). */
  private announce(name: string, event: object, attendeeId: string): void {
    emitAfterCommit(this.eventEmitter, this.logger, name, event, `attendee ${attendeeId}`);
  }
}

/** Refuses a caller whose event role doesn't moderate the chat, an organizer's included (#1552). */
function assertModerates(reader: ChatReader): void {
  if (!reader.moderates) {
    throw chatMuteNotAllowed();
  }
}

/**
 * The attendee a host mute is for, with the chat facts their access is
 * decided from. Not found for one who isn't on this event, one a host has
 * removed, one on an event that isn't live and a guest with no account, none
 * of whom has a chat to be held out of. Not mutable for one who moderates,
 * read from the same grants `chatAccess` reads, never from the role's name.
 */
async function readTarget(
  db: Pick<Prisma.TransactionClient, 'eventAttendee'>,
  eventId: string,
  attendeeId: string,
): Promise<MuteTarget> {
  const row = await db.eventAttendee.findFirst({
    where: { id: attendeeId, ...chatAttendeesWhere(eventId) },
    select: MUTE_TARGET_SELECT,
  });

  if (row === null || row.userId === null || row.user === null) {
    throw chatAttendeeNotFound();
  }

  const facts = toChatFacts(row);

  if (facts.grants.moderate) {
    throw chatAttendeeNotMutable();
  }

  return { facts, user: row.user, userId: row.userId };
}

/**
 * Takes the locks of a write, in the order the doc on {@link ChatMuteService}
 * gives, and judges it from what they hold: the caller's chat locks, then the
 * target's attendee row `FOR NO KEY UPDATE`, which waits on the target's own
 * send and a host's removal of them, and then the same two checks the plain
 * reads made, which a concurrent removal or role change may have outdated.
 */
async function lockTarget(
  tx: Prisma.TransactionClient,
  actor: Actor | null,
  eventId: string,
  attendeeId: string,
): Promise<MuteTarget> {
  assertModerates(await lockChatReader(tx, actor, eventId));

  const rows = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT id FROM event_attendees WHERE id = ${attendeeId} AND event_id = ${eventId} FOR NO KEY UPDATE`,
  );

  if (rows.length === 0) {
    throw chatAttendeeNotFound();
  }

  return readTarget(tx, eventId, attendeeId);
}

/** Sets the host mute under the locks, or leaves it where it already is as asked. */
async function setHostMute(
  tx: Prisma.TransactionClient,
  actor: Actor | null,
  eventId: string,
  attendeeId: string,
  until: Date | null,
): Promise<MuteWrite> {
  const { facts, user, userId } = await lockTarget(tx, actor, eventId, attendeeId);
  const now = new Date();

  // The wait for the locks can outlast the end the caller asked for.
  assertEndIsAhead(until, now);

  const held = heldAt(facts, now);
  const snapshot = (mute: HostMute): ChatHostMuteSnapshot => ({ id: attendeeId, eventId, userId, ...mute });

  if (held.hostMutedAt !== null && sameInstant(held.hostMutedUntil, until)) {
    return {
      changed: false,
      before: snapshot(held),
      after: snapshot(held),
      mutedAt: held.hostMutedAt,
      mutedUntil: until,
      user,
    };
  }

  // A host mute that holds keeps when it was set; one that has ended is a new one.
  const mutedAt = held.hostMutedAt ?? now;
  const after: HostMute = { hostMutedAt: mutedAt, hostMutedUntil: until };

  await tx.eventChatState.upsert({
    where: { attendeeId },
    create: { attendeeId, ...after },
    update: after,
    select: { id: true },
  });

  return { changed: true, before: snapshot(held), after: snapshot(after), mutedAt, mutedUntil: until, user };
}

/** Lifts the host mute under the locks, where one holds. */
async function liftHostMute(
  tx: Prisma.TransactionClient,
  actor: Actor | null,
  eventId: string,
  attendeeId: string,
): Promise<UnmuteWrite> {
  const { facts, userId } = await lockTarget(tx, actor, eventId, attendeeId);
  const held = heldAt(facts, new Date());
  const snapshot = (mute: HostMute): ChatHostMuteSnapshot => ({ id: attendeeId, eventId, userId, ...mute });

  // One that has ended is left as it is: it holds nothing to lift.
  if (held.hostMutedAt === null) {
    return { changed: false, before: snapshot(held), after: snapshot(NO_HOST_MUTE) };
  }

  await tx.eventChatState.update({ where: { attendeeId }, data: NO_HOST_MUTE, select: { id: true } });

  return { changed: true, before: snapshot(held), after: snapshot(NO_HOST_MUTE) };
}

/**
 * The host mute that holds at `now`, as `chatAccess` reads it, or none. One
 * that has ended is none, so a snapshot of it reads as no host mute.
 */
function heldAt(facts: ChatFacts, now: Date): HostMute {
  return isHostMuted(facts, now)
    ? { hostMutedAt: facts.hostMutedAt, hostMutedUntil: facts.hostMutedUntil }
    : NO_HOST_MUTE;
}

/** The end a request names, null for none. The DTO has checked it is a time with its offset that `Date` reads. */
function endOf(until: string | null | undefined): Date | null {
  return until == null ? null : new Date(until);
}

/** Refuses an end that isn't ahead of `now`: such a host mute would hold for no time at all. */
function assertEndIsAhead(until: Date | null, now: Date): void {
  if (until !== null && until.getTime() <= now.getTime()) {
    throw chatMuteEndPast();
  }
}

/** Whether two ends are the same instant, or both none. Timestamps are kept to the millisecond. */
function sameInstant(left: Date | null, right: Date | null): boolean {
  return left === null || right === null ? left === right : left.getTime() === right.getTime();
}
