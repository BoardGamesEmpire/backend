import type { Event } from '@bge/database';
import { liveEventWhere, Prisma } from '@bge/database';
import { t } from '@bge/i18n';
import { NotFoundException } from '@nestjs/common';
import assert from 'node:assert';
import { assertEventExists } from '../event-access.helpers';

/**
 * Locks the event's row `FOR NO KEY UPDATE` until the caller's transaction
 * ends, then reads the row again under the lock and returns it. An event
 * that isn't live answers 404 (`liveEventWhere`): one deleted itself, one
 * whose household is deleted (#992), and a missing row.
 *
 * The mode is the one an UPDATE of the row takes anyway, and the one a write
 * to the event's dates takes (`writeEventDates`), so writes to one event take
 * turns. A write that queued behind a delete finds the row deleted here and
 * answers as a request arriving after the delete would (#731, #795). Run it
 * first in the write's own transaction, and judge the write from the row it
 * returns.
 */
export async function lockLiveEvent(tx: Prisma.TransactionClient, id: string): Promise<Event> {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM events WHERE id = ${id} FOR NO KEY UPDATE`);

  const event = await tx.event.findUnique({ where: { id, ...liveEventWhere() } });
  assert(event, new NotFoundException(t('errors.event.not_found', { id })));

  return event;
}

/**
 * Locks the event's row `FOR SHARE` until the caller's transaction ends, then
 * checks under the lock that the event is live, answering 404 when it isn't
 * ({@link assertEventExists}): one deleted itself, or one whose household is
 * deleted (#992). Every write in this lib beneath an event that doesn't lock
 * the row already takes it, so none lands on an event a delete has taken
 * (#1065). Linking media to an event is the media lib's write, and doesn't
 * take it yet (#828).
 *
 * `FOR SHARE` conflicts with the `UPDATE` an event's delete runs, so the two
 * take turns: a write that locked first commits before the delete, and one
 * that queued behind the delete reads it deleted here and answers as a
 * request arriving after it would. `FOR KEY SHARE` would let the delete
 * through. A household's delete reads no event rows, so it needs no lock: a
 * write that read the household live counts as happening before it.
 *
 * It also holds the event's dates as they are, but for one column (below),
 * while the caller judges which lineups are still ahead (#551). A write to
 * the dates (`writeEventDates`) and a host's removal of a lineup game
 * (`LineupService.removeLineupGame`, through {@link lockLiveEvent}) take the
 * row `FOR NO KEY UPDATE`, which conflicts with this: whichever comes second
 * waits, then sees the first.
 * Without it, a supplier could leave while a date that has started is moved
 * to a start still to come. Their leaving would read the date as started and
 * keep their game in its lineup, and the move, reading before they left,
 * would see them in the event, so the lineup would end up ahead, holding a
 * game nobody is bringing.
 *
 * The one column a share doesn't hold is a date's `openedAt`. A check-in
 * takes only this share, and the first check-in to a date nobody has opened
 * stamps it (#1748). So under a share a date's schedule and status stay as
 * read, and a live date can't be ended or reopened, since a host's open, end
 * and reopen each take the row `FOR NO KEY UPDATE`. But a date read as not
 * open can go live before the caller commits. A write that needs a date to
 * stay not open takes {@link lockLiveEventDates} instead.
 *
 * Shares never wait on each other, so writes beneath one event run side by
 * side.
 *
 * The lock order, for every write that takes this beside other row locks,
 * stated here once (#551, #1221):
 *
 * - Take it as the transaction's first lock, except in the orders below that
 *   start elsewhere.
 * - A supply check, a write naming an offer as a game's supplier (a
 *   nomination, a direct add, or adding a nomination's game to the lineup):
 *   the attendee behind the offer, the offer and its collection entry,
 *   `FOR SHARE` in that order in one statement (`lockSupplier`), then this,
 *   then nominations.
 * - An account deleted (`releaseUserStamps`, then the user's row, #1655). First,
 *   in a transaction of its own: the events the user cancelled or deleted, or
 *   whose dates they cancelled, opened, ended or reopened, `FOR NO KEY UPDATE`
 *   in id order, then those dates, to clear the user from them. Then the user's
 *   row, and through its foreign keys their attendee rows, collection entries,
 *   invites, chat messages, reactions and check-ins, and the offers behind the
 *   entries. It takes no event's row or date's then, so it can't wait on
 *   a write that holds one, except for a stamp the user made after the first
 *   step began. A write that needs the attendee's row and one of the others takes
 *   the attendee's first, and one that holds any of them and then inserts a row
 *   naming the user takes the user's row first.
 * - An attendee leaving or coming back (`syncSuppliedGames`): this, then the
 *   attendee's row, then the collection entries behind their offers
 *   `FOR SHARE` in id order, then nominations, then lineup games.
 * - A game removed from a collection, or added back
 *   (`syncCollectionEntrySupply`): its user's row `FOR KEY SHARE`, for the
 *   reason a chat write takes it, then the collection entry's row, then, for
 *   one added back, the advisory lock of its user's collection quota (#1933),
 *   then each event's row `FOR SHARE` in ascending id order, then nominations,
 *   then lineup games.
 * - An invite accepted (#742): the invitee's user row `FOR KEY SHARE`, for the
 *   reason a chat write takes it (#1655), then this as a share, then the
 *   invite's row, then the accepting user's attendee row, then their chat
 *   state, where their read position is set to the latest message (#1550),
 *   read from the event's chat counter with no lock. A revived row then takes
 *   what a supplier coming back takes (above). An attendee removed: this, then the attendee's row, then
 *   the invites their standing sent or was offered. The accept and the removal
 *   cross in order, and are safe only because the accept's lock on the
 *   inviter's attendee row is the foreign key's `FOR KEY SHARE`, which the
 *   removal's `FOR NO KEY UPDATE` does not conflict with. Changing that lock
 *   mode would let the two wait on each other.
 * - An attendee's event role changed (`EventAttendeeService.changeRole`,
 *   #1171): this, then the attendee's row `FOR NO KEY UPDATE`, then their role
 *   row, their chat state and the outstanding invites they sent, as a removal
 *   takes them. It never locks the row of whoever makes the change, so two
 *   attendees changing each other's role don't wait on each other.
 * - An event invite sent (`EventInviteService.createInvite`, #1522): the
 *   inviter's user row `FOR KEY SHARE`, then the invitee's (#1655), then this,
 *   then the inviter's attendee row `FOR SHARE`, then the invite rows. The attendee's share makes it take
 *   turns with a change to the inviter's role and with their removal, which
 *   take that row before the invites too. The user's row comes first for the
 *   reason a chat write's does: the invite's foreign key takes it, and deleting
 *   the account locks it before it reaches the attendee's row. The invitee's
 *   does because the insert first stamps an invite of theirs that ran out.
 * - An event created (#742, #1932): the household's row as a share
 *   (`lockExistingHousehold`), then the event quota's advisory locks. With
 *   invitees, then the new event's row as a share, the invite quota's advisory
 *   lock and the invite rows.
 * - A chat write (`lockChatReader`, #1545): the caller's user row
 *   `FOR KEY SHARE`, then this as a share, then the caller's attendee row as a
 *   share. Then a send takes the event's chat counter, then the message's row,
 *   never before the counter, then the caller's chat state. An edit, a delete
 *   or a reaction (#1548) takes the message's row last. An edit and a reaction
 *   wait on nothing while they hold it. A delete then erases the message's
 *   reactions, which waits only where an account's deletion is removing one of
 *   them. The user row comes first because the account's deletion locks it, then
 *   reaches attendee and event rows through its foreign keys. The rest crosses
 *   the supply check in order, and is safe because both take the event's and
 *   attendee's rows as shares. A write that updates the attendee's row (an
 *   RSVP, a removal, an accept) holds this share already, and locks the chat
 *   state, where it does, only while holding that row. So a chat write waits
 *   for one of those holding nothing but shares, and once it has the row it
 *   waits on none of them. Foreign keys' `FOR KEY SHARE` on the two rows
 *   conflicts with neither share. One limit: a user who cancels or
 *   deletes an event while their account is being deleted can leave that stamp
 *   for the deletion's foreign keys to clear. If those reach the user's messages
 *   or reactions first, the deletion can wait on a delete of such a message, or
 *   a removal of a reaction from it, in that event, while it waits on the
 *   deletion. Postgres then fails one of the two: the chat write answers 409
 *   TRANSACTION_DEADLOCK, to be tried again, or the account's removal answers
 *   500 AUTH_FAILED with nothing deleted, and has to be repeated.
 * - A host mute, or lifting one (`ChatMuteService`, #1552): a chat write's
 *   locks first (`lockChatReader`: the caller's user row `FOR KEY SHARE`, this
 *   as a share, the caller's attendee row as a share), then the target's
 *   attendee row `FOR NO KEY UPDATE`, then the target's chat state, which it
 *   upserts or updates while holding that row. The target's row makes the write
 *   take turns with that attendee's own send, edit and delete, and with an RSVP
 *   or a host's removal of them, each of which takes the row as a share or
 *   `FOR NO KEY UPDATE`: whichever comes second sees the first, so a send under
 *   way commits before the host mute does, and the next one reads it. It waits
 *   for a chat write holding only shares, as a removal does, and that write
 *   waits on nothing the host mute holds, since the host mute takes no lock on
 *   the event's chat counter or messages. Two attendees who moderate the chat
 *   and give each other a host mute would each hold their own row as a share and wait to take the
 *   other's for update. The write avoids that by reading the target's facts
 *   first, on the plain client, and refusing a target who moderates with 409
 *   before any lock is taken, a lifting included. The transaction judges the
 *   target again under the locks. One limit: that read holds no lock, so if
 *   an event role gains the moderate grant between the two callers' plain
 *   reads and their locks, each can lock its own row and wait on the other's,
 *   which ends as a retryable deadlock (409 `TRANSACTION_DEADLOCK`) for one
 *   of them.
 * - A read position an attendee raises (`ReadPositionService`, #1550), and a
 *   chat mute they set or lift (`OwnChatMuteService`, #1551), take none of
 *   this, in no transaction. Each one's insert or update takes the attendee's
 *   chat state, and an insert then takes the attendee's row `FOR KEY SHARE`
 *   through the foreign key. It waits on nothing else. A write that locks a
 *   chat state does so holding that row as a share or `FOR NO KEY UPDATE`,
 *   neither of which a key share conflicts with, so none waits on the other in
 *   a cycle.
 * - A chat message's notifications (`ChatNotificationListener`, #1551): the
 *   message's row `FOR NO KEY UPDATE`, then, `FOR KEY SHARE`, the user rows of
 *   the readers it may tell, which the notification's foreign key would take
 *   for those it does. It takes no event or attendee row. A deletion of one of
 *   those accounts that locked the user's row first is waited for, and they
 *   are left out. Otherwise the deletion waits for this, and locks the
 *   messages they wrote only after their user row; this message isn't one,
 *   since its author is never a reader to tell, so the two alone don't wait on
 *   each other in a cycle. One limit, of the kind a chat write's has: one of
 *   those users who cancels the event while their account is being deleted can
 *   leave that stamp for the deletion's foreign keys to clear (#1655). A delete
 *   of this message, or the removal of a reaction from it, then holds the
 *   event's row as a share while it waits for the message's, so the three can
 *   wait on each other, and Postgres fails one of them. Failed here, nobody is
 *   told and nothing is recorded.
 * - A check-in (`EventCheckInService.checkIn`, #1748): the acting user's row
 *   `FOR KEY SHARE`, then this as a share, then the attendee's row
 *   `FOR SHARE`, then the check-in's row. An RSVP and a removal take this,
 *   then the attendee's row, in the same order, so the attendee's share
 *   makes each wait for the other, and a check-in never writes for an
 *   attendee removed after it read them. The insert takes `FOR KEY SHARE`,
 *   through its foreign keys, on the date's row, the attendee's and the
 *   acting user's, which it holds already. Last comes the date's row
 *   itself, for the `openedAt` stamp, as an `UPDATE` takes it. The stamp
 *   changes no key column, so it conflicts with no key share: two first
 *   check-ins each hold one on the date, and neither waits on the other's. The second waits only for the first's stamp, then
 *   matches no row. The stamp does wait for an availability vote
 *   (`submitAvailability`), which holds the date's row `FOR SHARE` after this
 *   share, and that vote waits on nothing a check-in holds. The user's row
 *   comes first for the reason a chat write's does: deleting the account
 *   locks it, then empties the attendee's `user_id`, a key column, which
 *   needs the attendee's row `FOR UPDATE`. Holding the user's row before the
 *   attendee's means a check-in and that deletion take the two rows in the
 *   same order, so one waits for the other. An undo
 *   takes this as a share, then the check-in's row `FOR UPDATE`, before it
 *   reads the check-in.
 * - None of these can wait on another in a cycle: each takes the event's row
 *   as a share, and shares never wait on each other.
 * - Removing a date writes to the nominations that name it while holding the
 *   event's row, so a nomination is locked only after it.
 * - A write that takes the row `FOR NO KEY UPDATE` takes
 *   {@link lockLiveEventDates} instead, and never this first: two writes that
 *   each hold the share and wait to raise it would wait on each other.
 */
export async function shareLiveEvent(tx: Prisma.TransactionClient, eventId: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM events WHERE id = ${eventId} FOR SHARE`);
  await assertTakesWrites(tx, eventId);
}

/**
 * Locks the event's row `FOR NO KEY UPDATE` until the caller's transaction
 * ends, as a write to the event's dates does, then checks under the lock that
 * the event takes writes, as {@link shareLiveEvent} does (#1065). Writes to
 * one event's dates, and changes to a date's status, take turns on it, and
 * one queued behind the event's delete answers 404.
 */
export async function lockLiveEventDates(tx: Prisma.TransactionClient, eventId: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM events WHERE id = ${eventId} FOR NO KEY UPDATE`);
  await assertTakesWrites(tx, eventId);
}

/**
 * Whether the event takes writes beneath it, read under the caller's lock on
 * its row: it is live (#992, #1065). The one check both locks above run, so
 * only a condition every such write must meet belongs here. Whether a
 * cancelled or archived event takes a write is that write's own check
 * (`assertEventTakesPlanning`, #956), made after its permission check, because
 * some writes that take these locks still go through.
 */
async function assertTakesWrites(tx: Prisma.TransactionClient, eventId: string): Promise<void> {
  await assertEventExists(tx, eventId);
}
