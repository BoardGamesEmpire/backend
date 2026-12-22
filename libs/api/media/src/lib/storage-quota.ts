import type { QuotaExecutor, QuotaService } from '@bge/quota';
import { QuotaExceededException } from '@bge/quota';

/**
 * Checks the uploader has room for `amount` more bytes. Soft-overage caps are
 * honored inside QuotaService (they allow and emit an event); only a hard cap
 * refuses here. The check reads through `executor`: a caller inside an
 * interactive transaction passes it, so the check reads on that connection
 * instead of taking a second one from the pool (#1251).
 */
export async function assertWithinStorageQuota(
  quota: Pick<QuotaService, 'check'>,
  uploaderId: string,
  amount: bigint,
  executor: QuotaExecutor,
): Promise<void> {
  const result = await quota.check('storage_bytes', amount, { userId: uploaderId }, executor);
  if (!result.allowed) {
    // `allowed` is false only on a hard violation; the binding fields are then set.
    // eslint-disable-next-line no-restricted-syntax -- quota metric key, not user copy; QuotaExceededException localizes its message in @bge/quota
    throw new QuotaExceededException('storage_bytes', result.scope!, result.limit!, result.currentUsage!, amount);
  }
}
