import type { RangeOutcome } from './byte-range';
import { resolveByteRange } from './byte-range';

/**
 * RFC 9110 §14 byte ranges as the signed stream route answers them (#62):
 * single ranges are honoured, several fall back to the whole file, and only a
 * satisfiable-looking range that lies outside the file is refused.
 */
describe('resolveByteRange', () => {
  const etag = '"abc123"';
  const full: RangeOutcome = { kind: 'full' };
  const unsatisfiable: RangeOutcome = { kind: 'unsatisfiable' };
  const partial = (start: number, end: number): RangeOutcome => ({ kind: 'partial', range: { start, end } });

  it.each<[string, string | undefined, number, RangeOutcome]>([
    ['no header', undefined, 10, full],
    ['a closed range', 'bytes=2-5', 10, partial(2, 5)],
    ['a single byte', 'bytes=0-0', 10, partial(0, 0)],
    ['the whole file as a range', 'bytes=0-9', 10, partial(0, 9)],
    ['an open-ended range', 'bytes=4-', 10, partial(4, 9)],
    ['an end past the last byte', 'bytes=7-100', 10, partial(7, 9)],
    ['the last byte alone', 'bytes=9-', 10, partial(9, 9)],
    ['a suffix range', 'bytes=-3', 10, partial(7, 9)],
    ['a suffix longer than the file', 'bytes=-50', 10, partial(0, 9)],
    [
      'a suffix too large to count, which is still longer than the file',
      'bytes=-99999999999999999999',
      10,
      partial(0, 9),
    ],
    ['a suffix of exactly the file', 'bytes=-10', 10, partial(0, 9)],
    ['an upper-case unit', 'BYTES=2-5', 10, partial(2, 5)],
    ['a range with surrounding spaces', 'bytes= 2-5 ', 10, partial(2, 5)],
    ['a start at the file size', 'bytes=10-', 10, unsatisfiable],
    ['a start past the file size', 'bytes=20-', 10, unsatisfiable],
    ['a start past the file size with an end', 'bytes=20-30', 10, unsatisfiable],
    ['a zero-length suffix', 'bytes=-0', 10, unsatisfiable],
    ['a number too large to count', 'bytes=99999999999999999999-', 10, unsatisfiable],
    ['any range of an empty file', 'bytes=0-', 0, unsatisfiable],
    ['a suffix of an empty file', 'bytes=-5', 0, unsatisfiable],
    ['an end before the start (invalid, ignored)', 'bytes=5-2', 10, full],
    [
      'an end before the start where both round to the same double (invalid, ignored)',
      'bytes=9007199254740993-9007199254740992',
      10,
      full,
    ],
    ['an end before the start, both too large to count (invalid, ignored)', 'bytes=100000000000000000001-1', 10, full],
    [
      'a start and end too large to count, in order',
      'bytes=99999999999999999999-99999999999999999999',
      10,
      unsatisfiable,
    ],
    ['neither bound', 'bytes=-', 10, full],
    ['a non-numeric bound (invalid, ignored)', 'bytes=a-b', 10, full],
    ['a negative start', 'bytes=-2-5', 10, full],
    ['an empty range set', 'bytes=', 10, full],
    ['a range unit it does not know', 'items=0-1', 10, full],
    ['several ranges', 'bytes=0-1,4-5', 10, full],
    ['several ranges, the first unsatisfiable', 'bytes=50-60,0-1', 10, full],
  ])('answers %s (%s, size %i) as expected', (_label, header, size, expected) => {
    expect(resolveByteRange(header, undefined, size, etag)).toEqual(expected);
  });

  describe('If-Range', () => {
    it('honours the range when the validator is the current entity tag', () => {
      expect(resolveByteRange('bytes=2-5', etag, 10, etag)).toEqual(partial(2, 5));
    });

    it('sends the whole file when the validator is a stale entity tag', () => {
      expect(resolveByteRange('bytes=2-5', '"stale"', 10, etag)).toEqual(full);
    });

    it('sends the whole file when the validator is a weak entity tag, even for the same tag', () => {
      expect(resolveByteRange('bytes=2-5', `W/${etag}`, 10, etag)).toEqual(full);
    });

    it('sends the whole file when the validator is a date, which never matches a strong entity tag', () => {
      expect(resolveByteRange('bytes=2-5', 'Wed, 21 Oct 2015 07:28:00 GMT', 10, etag)).toEqual(full);
    });

    it('sends the whole file for a stale validator even when the range would be unsatisfiable', () => {
      expect(resolveByteRange('bytes=20-', '"stale"', 10, etag)).toEqual(full);
    });

    it('ignores the validator when there is no Range header', () => {
      expect(resolveByteRange(undefined, '"stale"', 10, etag)).toEqual(full);
    });
  });
});
