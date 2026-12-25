import type { Actor } from '@bge/actor-context';
import { Action, DatabaseService, isPrismaForeignKeyConstraintError, ResourceType } from '@bge/database';
import { AbilityService } from '@bge/permissions';
import { Injectable } from '@nestjs/common';
import { chatReadRefusal, requireChatReader, requireChatUserId } from '../chat-refusals';
import type { ChatStandingDto } from './chat-standing.dto';
import { ChatStandingService } from './chat-standing.service';
import { latestChatSequence, raiseReadPosition } from './read-position';

/**
 * An attendee marking an event chat as read up to a chat message (#1550).
 *
 * A read position is its owner's alone, so nothing here emits a domain event
 * or a live frame, writes an audit row or logs a number. Anyone who reads the
 * chat may move theirs: it posts nothing, so it works in a cancelled or
 * archived event and under a host mute.
 */
@Injectable()
export class ReadPositionService {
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
   */
  async raise(actor: Actor | null, eventId: string, sequence: number): Promise<ChatStandingDto> {
    const { attendeeId } = await requireChatReader(this.db, actor, eventId);

    if (!this.abilityService.currentActorCan(Action.read, ResourceType.EventChatMessage, { eventId })) {
      throw chatReadRefusal('EVENT_CHAT_READ_NOT_ALLOWED');
    }

    const latest = await latestChatSequence(this.db, eventId);

    try {
      await raiseReadPosition(this.db, attendeeId, Math.min(sequence, latest));
    } catch (error) {
      // The event was deleted outright since the access read, which took the
      // attendee's row with it.
      if (isPrismaForeignKeyConstraintError(error)) {
        throw chatReadRefusal('EVENT_CHAT_NOT_FOUND');
      }

      throw error;
    }

    return this.standing(actor, eventId);
  }

  /**
   * Where the caller stands in the event chat, or the refusal that now holds
   * for one who has lost the chat since they were admitted.
   */
  private async standing(actor: Actor | null, eventId: string): Promise<ChatStandingDto> {
    const userId = requireChatUserId(actor);
    const chats = await this.standings.readableChats(this.db, userId, { eventId });
    const standing = (await this.standings.standingsOf(this.db, userId, chats)).get(eventId);

    if (standing === undefined) {
      // Throws the access read's own code. Where that still admits them, the
      // ability is what changed.
      await requireChatReader(this.db, actor, eventId);
      throw chatReadRefusal('EVENT_CHAT_READ_NOT_ALLOWED');
    }

    return standing;
  }
}
