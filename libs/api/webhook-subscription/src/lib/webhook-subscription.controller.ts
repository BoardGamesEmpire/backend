import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { CreateWebhookSubscriptionDto, UpdateWebhookSubscriptionDto } from '@bge/webhooks';
import { Body, Controller, Delete, Get, Logger, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map, tap } from 'rxjs/operators';
import { WebhookSubscriptionService } from './webhook-subscription.service';

/** What a write's answer says of its deliveries (#727). */
const JUDGED_AFTER_WRITE =
  "with `deliveryStoppedBy` as the list gives it, or null when it couldn't be worked out after the write committed (#727)";

@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('webhooks')
@UseGuards(PoliciesGuard)
@Controller('webhooks/subscriptions')
export class WebhookSubscriptionController {
  private readonly logger = new Logger(WebhookSubscriptionController.name);

  constructor(private readonly subscriptions: WebhookSubscriptionService) {}

  @ApiOperation({ summary: 'Create a webhook subscription' })
  @ApiResponse({
    status: Http.Created,
    description: `Subscription created, ${JUDGED_AFTER_WRITE}`,
  })
  @ApiResponse({
    status: Http.PaymentRequired,
    description: 'You have as many webhook subscriptions on as your quota allows (#1253)',
  })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      "You can't create a new subscription, for example through an API key whose scope reaches only one subscription; " +
      "or you can't receive one of the requested event types (WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN); " +
      "or you can't see the household or the resource the subscription names " +
      '(WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN, WEBHOOK_SUBSCRIPTION_INSTANCE_FORBIDDEN)',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.WebhookSubscription))
  @Post()
  create(@Body() dto: CreateWebhookSubscriptionDto) {
    return from(this.subscriptions.create(dto)).pipe(
      tap((sub) => this.logger.log(`Webhook subscription ${sub.id} created`)),
      map((subscription) => ({ message: t('success.webhook_subscription.created'), subscription })),
    );
  }

  @ApiOperation({ summary: 'List your webhook subscriptions' })
  @ApiResponse({
    status: Http.Ok,
    description:
      'Subscriptions retrieved. Each says in `deliveryStoppedBy` what stops its deliveries, worked out on this read ' +
      '(#727): WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN or WEBHOOK_SUBSCRIPTION_EVENT_TYPE_RETIRED (each with ' +
      '`eventType`), WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN, WEBHOOK_SUBSCRIPTION_INSTANCE_FORBIDDEN or ' +
      'WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE. Empty when nothing does',
  })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.WebhookSubscription))
  @Get()
  list() {
    return from(this.subscriptions.list()).pipe(map((subscriptions) => ({ subscriptions })));
  }

  @ApiOperation({ summary: 'Get a webhook subscription by ID' })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({
    status: Http.Ok,
    description: 'Subscription retrieved, with `deliveryStoppedBy` as the list gives it (#727)',
  })
  @ApiResponse({ status: Http.NotFound, description: 'Subscription not found' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.WebhookSubscription))
  @Get(':id')
  getById(@Param('id') id: string) {
    return from(this.subscriptions.getById(id)).pipe(map((subscription) => ({ subscription })));
  }

  @ApiOperation({ summary: 'Update a webhook subscription' })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({
    status: Http.Ok,
    description: `Subscription updated, ${JUDGED_AFTER_WRITE}`,
  })
  @ApiResponse({ status: Http.Forbidden, description: 'Not permitted to update this subscription' })
  @ApiResponse({
    status: Http.Conflict,
    description: 'Changes event types of a subscription whose API key is deleted, disabled or expired',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.WebhookSubscription))
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateWebhookSubscriptionDto) {
    return from(this.subscriptions.update(id, dto)).pipe(
      map((subscription) => ({ message: t('success.webhook_subscription.updated', { id }), subscription })),
    );
  }

  @ApiOperation({ summary: 'Disable a webhook subscription' })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({
    status: Http.Ok,
    description: `Subscription disabled, ${JUDGED_AFTER_WRITE}`,
  })
  @ApiResponse({ status: Http.Forbidden, description: 'Not permitted to update this subscription' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.WebhookSubscription))
  @Post(':id/disable')
  disable(@Param('id') id: string) {
    return from(this.subscriptions.disable(id)).pipe(
      map((subscription) => ({ message: t('success.webhook_subscription.disabled', { id }), subscription })),
    );
  }

  @ApiOperation({ summary: 'Re-activate a disabled or failed subscription' })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({
    status: Http.Ok,
    description: `Subscription re-activated, ${JUDGED_AFTER_WRITE}`,
  })
  @ApiResponse({
    status: Http.PaymentRequired,
    description: 'You have as many webhook subscriptions on as your quota allows (#1253)',
  })
  @ApiResponse({ status: Http.Forbidden, description: 'Not permitted to update this subscription' })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'The API key it was made through is deleted, disabled or expired (WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE), ' +
      'or it names an event type this server no longer has (WEBHOOK_SUBSCRIPTION_EVENT_TYPE_RETIRED)',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.WebhookSubscription))
  @Post(':id/reactivate')
  reactivate(@Param('id') id: string) {
    return from(this.subscriptions.reactivate(id)).pipe(
      map((subscription) => ({ message: t('success.webhook_subscription.reactivated', { id }), subscription })),
    );
  }

  @ApiOperation({ summary: 'Delete a webhook subscription' })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Subscription deleted' })
  @ApiResponse({ status: Http.Forbidden, description: 'Not permitted to delete this subscription' })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.WebhookSubscription))
  @Delete(':id')
  remove(@Param('id') id: string) {
    return from(this.subscriptions.remove(id)).pipe(
      tap(() => this.logger.log(`Webhook subscription ${id} deleted`)),
      map(() => ({ message: t('success.webhook_subscription.deleted', { id }) })),
    );
  }
}
