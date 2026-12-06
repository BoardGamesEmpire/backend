import { AuditContextService } from '@bge/actor-context';
import type { I18nTranslations } from '@bge/i18n';
import type { ArgumentsHost } from '@nestjs/common';
import { Catch } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import type { Socket } from 'socket.io';
import { WsErrorFilter } from '../filters';
import { LiveFrameOrder } from './live-frame-order';

/**
 * The live namespace's error filter: `WsErrorFilter`'s answer, after ending
 * the frame in `LiveFrameOrder` (#1533). A frame a guard or the pipe refuses
 * never reaches its handler, so this is the only place it ends; a frame its
 * handler threw for has already ended there, and ending it again does nothing.
 *
 * Nest tries a gateway's filters in reverse declaration order and takes the
 * first that matches. Declared on `LiveGateway`, after `AuthenticatedGateway`
 * binds `WsErrorFilter`, this catch-all is tried first and answers in its
 * place, so a frame is answered once.
 */
@Catch()
export class LiveFrameFilter extends WsErrorFilter {
  constructor(
    i18n: I18nService<I18nTranslations>,
    auditContext: AuditContextService,
    private readonly order: LiveFrameOrder,
  ) {
    super(i18n, auditContext);
  }

  override async catch(exception: unknown, host: ArgumentsHost): Promise<void> {
    const ws = host.switchToWs();
    this.order.releaseBody(ws.getClient<Socket>(), ws.getData());

    await super.catch(exception, host);
  }
}
