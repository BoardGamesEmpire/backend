import { SessionEndedEvent } from '@bge/auth';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { endSessionOnEveryNamespace } from '../base/authenticated.gateway';

/**
 * Closes the sockets of a session as it ends (#1535): signed out, revoked, or
 * every session of a user ended at once, such as on a password change. The
 * session storage announces each end, and this relays it to every
 * authenticated namespace, `games/search` as well as `live`, and through them
 * to the other api processes.
 *
 * What ends with no announcement, such as a session that expired, is left to
 * each socket's expiry timer and to the live sweep.
 */
@Injectable()
export class SessionEndRelay {
  private readonly logger = new Logger(SessionEndRelay.name);

  @OnEvent(SessionEndedEvent.eventName)
  handle(event: SessionEndedEvent): void {
    const { ending } = event;
    const which = ending.kind === 'session' ? `sessionId=${ending.sessionId}` : `revokedBefore=${ending.revokedBefore}`;
    this.logger.debug(`Ending the sockets of an ended session: kind=${ending.kind} userId=${ending.userId} ${which}`);

    endSessionOnEveryNamespace(ending);
  }
}
