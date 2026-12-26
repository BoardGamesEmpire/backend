import type { PaginationWire } from '../household/household-wire';
import { asPagination } from '../household/household-wire';
import type { HttpResponseLike, RequestDescription } from '../support/wire';
import { envelopeFailure, isRecord } from '../support/wire';

/**
 * Fail-loud parsers for the quota list envelopes, on the pattern
 * `household/household-wire.ts` sets.
 */

/** The fields the assertions read. `limit` travels as a string (a BigInt column). */
export interface QuotaWire {
  readonly createdById: string | null;
  readonly description: string | null;
  readonly enforced: boolean;
  readonly householdId: string | null;
  readonly id: string;
  readonly limit: string;
  readonly period: string | null;
  readonly resource: string;
  readonly scope: string;
  readonly scopeId: string | null;
  readonly updatedById: string | null;
}

/** Both quota lists: `{ quotas: [...], pagination }`. */
export interface QuotasEnvelope {
  readonly pagination: PaginationWire;
  readonly quotas: readonly QuotaWire[];
}

const fail = envelopeFailure('apps/api-e2e/src/quota/quota-wire.ts');

function asQuota(value: unknown): QuotaWire | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  return typeof value['id'] === 'string' && typeof value['limit'] === 'string'
    ? (value as unknown as QuotaWire)
    : undefined;
}

/** `GET /api/quotas` and `GET /api/households/:householdId/quotas`, in the shared envelope (#374). */
export function quotasEnvelope(response: HttpResponseLike, request: RequestDescription): QuotasEnvelope {
  if (!isRecord(response.body)) {
    return fail('the body is not an object', request, response);
  }

  const quotas = response.body['quotas'];
  if (!Array.isArray(quotas)) {
    return fail("it carried no 'quotas' array", request, response);
  }

  const rows: QuotaWire[] = [];
  for (const entry of quotas) {
    const row = asQuota(entry);
    if (row === undefined) {
      return fail("one of its quotas is not an object with a string id and 'limit'", request, response);
    }

    rows.push(row);
  }

  const pagination = asPagination(response.body['pagination']);
  if (pagination === undefined) {
    return fail(
      "it carried no 'pagination' envelope whose page, limit, total, totalPages and hasMore agree",
      request,
      response,
    );
  }

  if (rows.length > pagination.limit || rows.length > pagination.total) {
    return fail("its page is longer than its 'pagination' limit or total", request, response);
  }

  // Rows past the final page mean `skip` was dropped or worked out wrong. An
  // empty page there is the right answer.
  if (rows.length > 0 && pagination.page > pagination.totalPages) {
    return fail("it carried quotas on a page past its 'pagination' totalPages", request, response);
  }

  return { quotas: rows, pagination };
}
