import type { Actor } from '@bge/actor-context';
import { Action, DatabaseService, isPrismaForeignKeyConstraintError, ResourceType } from '@bge/database';
import { logFailure } from '@bge/logger';
import { AbilityService } from '@bge/permissions';
import { Injectable, Logger } from '@nestjs/common';
import { chatReadRefusal, requireChatReader, requireChatUserId } from '../chat-refusals';
import { markChatNotificationsRead } from '../notify/chat-notifications';
import type { ChatStandingDto } from './chat-standing.dto';
import { ChatStandingService } from './chat-standing.service';
import { latestChatSequence, raiseReadPosition } from './read-position';

/**
 * An attendee marking an event chat as read up to a chat message (#1550).
 *
 * A read position is its owner's alone, so nothing here emits a domain event
 * or a live frame, writes an audit row or logs a number. A raise does mark the
 * chat notifications it passes as read (#1551). Anyone who reads the
 * chat may move theirs: it posts nothing, so it works in a cancelled or
 * archived event and under a host mute.
 */
@Injectable()
export class ReadPositionService {
  private readonly logger = new Logger(ReadPositionService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
    private readonly standings: ChatStandingService,
  ) {}

  /**
   * Raises the caller's read position to `sequence`, or to the latest chat
   * message's where that is lower, and answers where they then stand. A number
   * behind the read position changes nothing.
   *
   * The caller's access is asked as the history asks it, then asked again by
   * the read back. There is no transaction and no `lockChatReader` between
   * them: each statement is atomic, a read position only rises, and being
   * removed meanwhile harms nothing, since the attendee's row is kept. A send
   * that crosses this one holds the chat counter's lock and sets a number
   * higher than any committed one, so reading the counter without that lock is
   * safe. `shareLiveEvent`'s notes say what the write itself locks.
   *
   * The chat notifications the position passes are then marked read (#1551),
   * up to the number the position was raised to and never the request's: a
   * message arriving meanwhile would be marked read unseen. A failure to mark
   * is logged, and the raise stands.
   */
  async raise(actor: Actor | null, eventId: string, sequence: number): Promise<ChatStandingDto> {
    const userId = requireChatUserId(actor);
    const { attendeeId } = await requireChatReader(this.db, actor, eventId);

    if (!this.abilityService.currentActorCan(Action.read, ResourceType.EventChatMessage, { eventId })) {
      throw chatReadRefusal('EVENT_CHAT_READ_NOT_ALLOWED');
    }

    const through = Math.min(sequence, await latestChatSequence(this.db, eventId));
    // Read before the raise, so that what the raise passes is known.
    const before = await this.db.eventChatState.findUnique({
      where: { attendeeId },
      select: { lastReadSequence: true },
    });

    try {
      await raiseReadPosition(this.db, attendeeId, through);
    } catch (error) {
      // The event was deleted outright since the access read, which took the
      // attendee's row with it.
      if (isPrismaForeignKeyConstraintError(error)) {
        throw chatReadRefusal('EVENT_CHAT_NOT_FOUND');
      }

      throw error;
    }

    await this.markPassed(eventId, userId, before?.lastReadSequence ?? 0, through);

    return this.standings.requireStanding(actor, eventId);
  }

  private async markPassed(eventId: string, userId: string, after: number, through: number): Promise<void> {
    try {
      await markChatNotificationsRead(this.db, { after, eventId, through, userId });
    } catch (error) {
      logFailure(this.logger, `Failed to mark chat notifications read eventId=${eventId} userId=${userId}`, error);
    }
  }
}
