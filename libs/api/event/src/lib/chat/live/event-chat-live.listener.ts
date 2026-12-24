import type { LivePublisher } from '@bge/live';
import { LIVE_PUBLISHER } from '@bge/live';
import { describeThrown } from '@bge/logger';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ChatMessageService } from '../chat-message.service';
import { ChatEvents } from '../constants';
import type {
  ChatMessageDeletedEvent,
  ChatMessageEditedEvent,
  ChatMessageSentEvent,
  ChatReactionChangedEvent,
} from '../events/chat.events';
import { ChatLiveFrames, eventChatTopic } from './event-chat-live.constants';

/**
 * Publishes each chat message to its event chat's live topic as it is sent,
 * edited or deleted, or its reactions change (#1546, #1548). The frame is the
 * message itself, as the REST routes serve it, since everyone the live topic
 * admits reads all of it.
 *
 * It reads the message again and publishes what the row holds then, so a
 * frame built after a delete has committed carries none of the text it erased,
 * and each frame says the message's `revision`, so a client keeps the newer of
 * two that arrive out of order. A delete that commits while a frame is being
 * built, between its read and its publish, doesn't stop that frame: it still
 * carries the text, at a lower revision than the frame the delete sends, in
 * whichever order the two arrive. It goes only to readers of the whole chat, who could read the
 * message until then, and stays in the Redis stream until the age trim, as a
 * frame published just before the delete does.
 *
 * The write has committed and been answered by then, so a failure to read or
 * to publish is one warning, naming the message and never its text. A client
 * that missed a frame catches up over REST: the history's `after` brings the
 * messages it lacks, and reading again the pages it holds brings the edits,
 * reaction changes and deletes, which move no sequence (#1545).
 */
@Injectable()
export class EventChatLiveListener {
  private readonly logger = new Logger(EventChatLiveListener.name);

  constructor(
    @Inject(LIVE_PUBLISHER) private readonly publisher: LivePublisher,
    private readonly messages: ChatMessageService,
  ) {}

  @OnEvent(ChatEvents.MessageDeleted, { async: true })
  async handleDeleted(event: ChatMessageDeletedEvent): Promise<void> {
    await this.publish(ChatLiveFrames.MessageDeleted, event.after);
  }

  @OnEvent(ChatEvents.MessageEdited, { async: true })
  async handleEdited(event: ChatMessageEditedEvent): Promise<void> {
    await this.publish(ChatLiveFrames.MessageEdited, event.after);
  }

  @OnEvent(ChatEvents.ReactionChanged, { async: true })
  async handleReactionChanged(event: ChatReactionChangedEvent): Promise<void> {
    await this.publish(ChatLiveFrames.ReactionChanged, event.after);
  }

  @OnEvent(ChatEvents.MessageSent, { async: true })
  async handleSent(event: ChatMessageSentEvent): Promise<void> {
    await this.publish(ChatLiveFrames.MessageCreated, event.after);
  }

  private async publish(frame: ChatLiveFrames, { eventId, id }: { eventId: string; id: string }): Promise<void> {
    try {
      const message = await this.messages.forEveryReader(eventId, id);

      if (message !== null) {
        this.publisher.publish(eventChatTopic(eventId), frame, message);
      }
    } catch (error) {
      this.logger.warn(
        `Failed to publish live frame ${frame} for eventId=${eventId} messageId=${id}: ${describeThrown(error)}`,
      );
    }
  }
}
