import type { ByteRange } from '@boardgamesempire/storage-contract';

/** How a signed download answers its `Range` header (#62). */
export type RangeOutcome =
  | { readonly kind: 'full' }
  | { readonly kind: 'partial'; readonly range: ByteRange }
  | { readonly kind: 'unsatisfiable' };

/** The request headers a range answer depends on, as the stream route reads them (#62). */
export interface StreamRangeHeaders {
  readonly ifRange?: string | undefined;
  readonly range?: string | undefined;
}

const FULL: RangeOutcome = { kind: 'full' };
const UNSATISFIABLE: RangeOutcome = { kind: 'unsatisfiable' };

/** `bytes=` and nothing else is a range unit this route understands (RFC 9110 §14.1.1). */
const BYTES_UNIT = /^bytes=/i;

/** One byte-range-spec: `first-last`, `first-` or `-suffix-length`, digits only. */
const SINGLE_SPEC = /^(\d*)-(\d*)$/;

/**
 * Resolves a `Range` header against the media's size (RFC 9110 §14, #62).
 *
 * - Only a single `bytes` range is honoured. Several ranges, another unit, a
 *   syntactically invalid spec (`bytes=5-2`, `bytes=a-b`) or a failed
 *   `If-Range` all answer the whole file, which the RFC allows and asks for.
 * - `If-Range` must equal the strong entity tag exactly. A weak tag
 *   (`W/"…"`) or an HTTP date never matches a strong comparison, so both fall
 *   back to the whole file.
 * - A well-formed range that starts at or past the end (a first byte too large
 *   to count is past it), a suffix of zero bytes, or any range of an empty file
 *   is unsatisfiable.
 * - An `end` past the last byte is clamped to it, and a suffix longer than the
 *   file, however long, is the whole file as a partial answer.
 */
export function resolveByteRange(
  rangeHeader: string | undefined,
  ifRange: string | undefined,
  size: number,
  etag: string,
): RangeOutcome {
  if (rangeHeader === undefined || !BYTES_UNIT.test(rangeHeader.trim())) {
    return FULL;
  }

  if (ifRange !== undefined && ifRange.trim() !== etag) {
    return FULL;
  }

  const set = rangeHeader.trim().replace(BYTES_UNIT, '');
  if (set.includes(',')) {
    return FULL;
  }

  const match = SINGLE_SPEC.exec(set.trim());
  if (!match) {
    return FULL;
  }

  const [, first = '', last = ''] = match;
  if (first === '' && last === '') {
    return FULL;
  }

  return first === '' ? resolveSuffix(Number(last), size) : resolveBounds(first, last, size);
}

/** `bytes=-n`: the last `n` bytes. A suffix too large to count is still longer than the file, so it selects the whole file. */
function resolveSuffix(length: number, size: number): RangeOutcome {
  if (length === 0 || size === 0) {
    return UNSATISFIABLE;
  }

  return { kind: 'partial', range: { start: Math.max(size - length, 0), end: size - 1 } };
}

/**
 * `bytes=a-b` and `bytes=a-`. The bounds are ordered as written, before either
 * becomes a `Number`: two bounds past 2^53 can round to the same double, and a
 * reversed pair must still be ignored rather than refused.
 */
function resolveBounds(first: string, last: string, size: number): RangeOutcome {
  if (last !== '' && BigInt(last) < BigInt(first)) {
    return FULL; // invalid, so ignored (RFC 9110 §14.1.2)
  }

  const start = Number(first);
  const end = last === '' ? Number.POSITIVE_INFINITY : Number(last);
  if (!Number.isSafeInteger(start) || start >= size) {
    return UNSATISFIABLE;
  }

  return { kind: 'partial', range: { start, end: Math.min(end, size - 1) } };
}
