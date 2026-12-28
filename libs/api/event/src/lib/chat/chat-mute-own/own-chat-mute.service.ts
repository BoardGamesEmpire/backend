import type { Actor } from '@bge/actor-context';
import { Action, DatabaseService, isPrismaForeignKeyConstraintError, ResourceType } from '@bge/database';
import { AbilityService } from '@bge/permissions';
import { Injectable } from '@nestjs/common';
import { chatReadRefusal, requireChatReader } from '../chat-refusals';
import type { ChatStandingDto } from '../read-position/chat-standing.dto';
import { ChatStandingService } from '../read-position/chat-standing.service';

/**
 * The chat mute: an attendee silencing an event chat's notifications for
 * themselves, and undoing it (#1551). It has no end time, and changes nothing
 * else: they still read and post, and their unread count still counts. The
 * host mute, which stops an attendee posting, is `ChatMuteService`'s.
 *
 * A chat mute is its owner's alone, so nothing here emits a domain event or a
 * live frame, writes an audit row or logs anything. Anyone who reads the chat
 * may set or lift theirs: it posts nothing, so it works in a cancelled or
 * archived event and under a host mute.
 *
 * The caller's access is asked as the history asks it, then asked again by the
 * read back. There is no transaction and no `lockChatReader` between them, for
 * the reasons on `ReadPositionService.raise`. `shareLiveEvent`'s notes say
 * what the writes lock.
 */
@Injectable()
export class OwnChatMuteService {
  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
    private readonly standings: ChatStandingService,
  ) {}

  /**
   * Mutes the event chat for the caller, and answers where they then stand.
   * Muting a muted chat keeps the time it was first muted.
   */
  async mute(actor: Actor | null, eventId: string): Promise<ChatStandingDto> {
    const attendeeId = await this.requireHistoryReader(actor, eventId);
    const chatMutedAt = new Date();

    try {
      // The insert does nothing where the attendee has a chat state already,
      // and the update's guard leaves a chat mute that is there as it is.
      const { count } = await this.db.eventChatState.createMany({
        data: [{ attendeeId, chatMutedAt }],
        skipDuplicates: true,
      });

      if (count === 0) {
        await this.db.eventChatState.updateMany({ where: { attendeeId, chatMutedAt: null }, data: { chatMutedAt } });
      }
    } catch (error) {
      throw asChatRefusal(error);
    }

    return this.standings.requireStanding(actor, eventId);
  }

  /**
   * Lifts the caller's chat mute, and answers where they then stand. An
   * attendee with no chat state has none to lift, so none is made.
   */
  async unmute(actor: Actor | null, eventId: string): Promise<ChatStandingDto> {
    const attendeeId = await this.requireHistoryReader(actor, eventId);

    try {
      await this.db.eventChatState.updateMany({
        where: { attendeeId, chatMutedAt: { not: null } },
        data: { chatMutedAt: null },
      });
    } catch (error) {
      throw asChatRefusal(error);
    }

    return this.standings.requireStanding(actor, eventId);
  }

  /**
   * The id of the caller's attendee row, refusing whoever the history would be
   * refused to: by the chat's access, then by their ability.
   */
  private async requireHistoryReader(actor: Actor | null, eventId: string): Promise<string> {
    const { attendeeId } = await requireChatReader(this.db, actor, eventId);

    if (!this.abilityService.currentActorCan(Action.read, ResourceType.EventChatMessage, { eventId })) {
      throw chatReadRefusal('EVENT_CHAT_READ_NOT_ALLOWED');
    }

    return attendeeId;
  }
}

/**
 * What a failed write of a chat state answers: 404 for a foreign key error,
 * since the event was deleted outright since the access read, which took the
 * attendee's row with it. Anything else is answered as it is.
 */
function asChatRefusal(error: unknown): unknown {
  return isPrismaForeignKeyConstraintError(error) ? chatReadRefusal('EVENT_CHAT_NOT_FOUND') : error;
}
