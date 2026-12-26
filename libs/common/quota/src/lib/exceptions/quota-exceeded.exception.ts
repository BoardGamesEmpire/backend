import type { QuotaScope } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';
import type { QuotaResource } from '../constants/quota-resource';
import type { QuotaRefusal } from '../interfaces';

/**
 * The refusal's message per quota resource: a whole sentence for each, rather
 * than the raw resource name and scope interpolated into one frame. The fields
 * still carry `resource` and `scope` for a client that branches on them (#1114).
 */
const QUOTA_EXCEEDED_MESSAGE = {
  household_member_count: 'errors.quota.exceeded.household_member_count',
  webhook_subscription_count: 'errors.quota.exceeded.webhook_subscription_count',
  storage_bytes: 'errors.quota.exceeded.storage_bytes',
  plugin_install_count: 'errors.quota.exceeded.plugin_install_count',
  household_invite_count: 'errors.quota.exceeded.household_invite_count',
  event_invite_count: 'errors.quota.exceeded.event_invite_count',
  event_count: 'errors.quota.exceeded.event_count',
  household_count: 'errors.quota.exceeded.household_count',
  collection_entry_count: 'errors.quota.exceeded.collection_entry_count',
} as const satisfies Record<QuotaResource, I18nPath>;

/**
 * A write refused by a hard quota. `QuotaService.take(...)` throws it, and so
 * does a caller of `check` or `consume` that has something to do before it
 * refuses. Carries the binding quota so the client knows which one refused it
 * and by how much, beside the code `QUOTA_EXCEEDED` (#1260). Bigints are
 * serialized as strings in the response body. A rolling quota's refusal adds
 * its `period` and `nextPlaceAt`, when trying again can work (#1934).
 *
 * Whether 402 is the right status for a quota is #288's question.
 */
export class QuotaExceededException extends CodedHttpException {
  readonly currentUsage: bigint;
  readonly limit: bigint;
  readonly scope: QuotaScope;

  constructor(
    readonly resource: QuotaResource,
    { scope, limit, currentUsage, period, nextPlaceAt }: QuotaRefusal,
    readonly attemptedAmount: bigint,
  ) {
    super(Http.PaymentRequired, 'QUOTA_EXCEEDED', t(QUOTA_EXCEEDED_MESSAGE[resource]), {
      fields: {
        resource,
        scope,
        limit: limit.toString(),
        currentUsage: currentUsage.toString(),
        attemptedAmount: attemptedAmount.toString(),
        ...(period === null ? {} : { period, nextPlaceAt: nextPlaceAt?.toISOString() ?? null }),
      },
    });

    this.scope = scope;
    this.limit = limit;
    this.currentUsage = currentUsage;
  }
}
