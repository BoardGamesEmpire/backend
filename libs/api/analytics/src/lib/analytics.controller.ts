import { AuditContextService, isAnonymousActor, isUserActor } from '@bge/actor-context';
import { AnalyticsDeliveryService, AnalyticsRecipientsService } from '@bge/analytics-host';
import { t } from '@bge/i18n';
import { PluginInventoryService } from '@bge/plugin';
import { UserAndIpThrottle } from '@bge/throttling';
import type { AnalyticsBatch } from '@boardgamesempire/plugin-contract';
import { Body, Controller, ForbiddenException, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import {
  ANALYTICS_IP_THROTTLE_LIMIT,
  ANALYTICS_THROTTLE_TTL_MS,
  ANALYTICS_USER_THROTTLE_LIMIT,
} from './analytics.constants';
import { analyticsBusy, analyticsNamesSender } from './analytics.errors';
import { AnalyticsBatchDto } from './dto/analytics-batch.dto';

/**
 * Analytics ingest (#49). An app sends the events of a user who agreed, and the
 * server passes them to the recipients that user agreed to. It stores nothing
 * and logs nothing here: the request names the user and the body the device,
 * and nothing here records the two together.
 *
 * No policy check, as with signed-in discovery, which names the recipients: any
 * signed-in user may send their own events, an anonymous user included, so
 * `requireSessionUserId`, which refuses one, isn't the floor. An API key is
 * refused: analytics is what a person did in the app.
 */
@ApiTags('analytics')
@ApiBearerAuth()
@Controller('analytics')
export class AnalyticsController {
  constructor(
    private readonly auditContext: AuditContextService,
    private readonly inventory: PluginInventoryService,
    private readonly recipients: AnalyticsRecipientsService,
    private readonly delivery: AnalyticsDeliveryService,
  ) {}

  @ApiOperation({
    summary: 'Send analytics events to the recipients the user agreed to',
    description:
      'For any signed-in user, anonymous users included; API keys are refused. The server passes the events to ' +
      'each named recipient that is still listed by `GET /api/discovery/server`, without saying who sent them, ' +
      'and stores none. A 202 is final: drop the events, whether or not every recipient took them, since nothing ' +
      'is retried. On a 503 or a 429, keep them and send them again later. On a 413, the body is over the ' +
      "server's 256 KB limit, which a batch of large events can reach below the most events allowed: send fewer at " +
      'a time.',
  })
  @ApiResponse({ status: Http.Accepted, description: 'Taken. There is no body' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'The batch is not the shape described, or, as `ANALYTICS_NAMES_SENDER`, it holds the account id of whoever ' +
      'sent it. Sending it again gets the same answer',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'The request is not signed in' })
  @ApiResponse({ status: Http.Forbidden, description: 'API keys may not send analytics events' })
  @ApiResponse({
    status: Http.PayloadTooLarge,
    description: '`REQUEST_TOO_LARGE`: the body is over 256 KB, so nothing was taken; send fewer events at a time',
  })
  @ApiResponse({ status: Http.TooManyRequests, description: 'Too many batches; send them again later' })
  @ApiResponse({
    status: Http.ServiceUnavailable,
    description: '`ANALYTICS_BUSY`: nothing was delivered; send the batch again later',
  })
  @UserAndIpThrottle({
    userLimit: ANALYTICS_USER_THROTTLE_LIMIT,
    ipLimit: ANALYTICS_IP_THROTTLE_LIMIT,
    ttlMs: ANALYTICS_THROTTLE_TTL_MS,
  })
  @HttpCode(Http.Accepted)
  @Post('events')
  async ingest(@Body() dto: AnalyticsBatchDto): Promise<void> {
    const actor = this.auditContext.getActor();

    if (actor === null || !(isUserActor(actor) || isAnonymousActor(actor))) {
      throw new ForbiddenException(t('common.forbidden.action'));
    }

    // Field by field: a sink gets the batch and nothing else that was sent.
    const batch: AnalyticsBatch = {
      deviceId: dto.deviceId,
      events: dto.events.map(({ id, name, occurredAt, properties }) => ({ id, name, occurredAt, properties })),
      schemaVersion: dto.schemaVersion,
    };

    // Searched whole, since an account id fits a device id, an event's id or
    // name, and a property's name or value, alone or as part of a longer one.
    if (JSON.stringify(batch).includes(actor.userId)) {
      throw analyticsNamesSender();
    }

    // A recipient no longer running is passed over, not refused: a refusal
    // would have the app send the batch for good.
    const named = this.recipients
      .among(await this.inventory.listRunningOnServer())
      .filter(({ id }) => dto.recipients.includes(id));

    if (!this.delivery.accept(batch, named)) {
      throw analyticsBusy();
    }
  }
}
