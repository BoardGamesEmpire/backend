import { CORRELATION_ID_MAX_LENGTH, parseTraceparent, resolveCorrelationId } from './correlation.js';

describe('parseTraceparent', () => {
  it('extracts the trace_id from a valid traceparent', () => {
    const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    expect(parseTraceparent(traceparent)).toBe('0af7651916cd43dd8448eb211c80319c');
  });

  it('trims surrounding whitespace', () => {
    const traceparent = '   00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01\t';
    expect(parseTraceparent(traceparent)).toBe('0af7651916cd43dd8448eb211c80319c');
  });

  it('returns null for undefined input', () => {
    expect(parseTraceparent(undefined)).toBeNull();
  });

  it('returns null for malformed traceparent', () => {
    expect(parseTraceparent('not-a-traceparent')).toBeNull();
    expect(parseTraceparent('00-abc-def-01')).toBeNull();
  });

  it('returns null when trace_id is all zeros (invalid per W3C spec)', () => {
    const traceparent = `00-${'0'.repeat(32)}-b7ad6b7169203331-01`;
    expect(parseTraceparent(traceparent)).toBeNull();
  });

  it('rejects uppercase hex (spec forbids it)', () => {
    const traceparent = '00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01';
    expect(parseTraceparent(traceparent)).toBeNull();
  });
});

describe('resolveCorrelationId', () => {
  it('prefers traceparent over x-correlation-id', () => {
    const id = resolveCorrelationId({
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      correlationId: 'should-be-ignored',
    });
    expect(id).toBe('0af7651916cd43dd8448eb211c80319c');
  });

  it('falls back to x-correlation-id when traceparent is malformed', () => {
    const id = resolveCorrelationId({
      traceparent: 'garbage',
      correlationId: 'corr-123',
    });
    expect(id).toBe('corr-123');
  });

  it('falls back to x-correlation-id when traceparent is missing', () => {
    expect(resolveCorrelationId({ correlationId: 'corr-456' })).toBe('corr-456');
  });

  it('generates a UUID when neither header is present', () => {
    const id = resolveCorrelationId({});
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  it('generates a UUID when correlation-id is whitespace only', () => {
    const id = resolveCorrelationId({ correlationId: '   ' });
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  describe('the accepted form of x-correlation-id (#1942)', () => {
    // A caller's value reaches the indexed audit_logs.correlation_id column,
    // where an oversized one fails the audit insert.
    it.each([
      ['a UUID', '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b'],
      ['a 32-hex trace id', '0af7651916cd43dd8448eb211c80319c'],
      ['letters, digits and ._:-', 'svc.api:req_42-A'],
      ['the longest accepted value', 'a'.repeat(CORRELATION_ID_MAX_LENGTH)],
    ])('accepts %s', (_label, value) => {
      expect(resolveCorrelationId({ correlationId: value })).toBe(value);
    });

    it('accepts a value with surrounding whitespace, trimmed', () => {
      expect(resolveCorrelationId({ correlationId: '  corr-789\t' })).toBe('corr-789');
    });

    it.each([
      ['one character too long', 'a'.repeat(CORRELATION_ID_MAX_LENGTH + 1)],
      ['4 KB long', 'a'.repeat(4096)],
      ['an inner space', 'corr 123'],
      ['a slash', 'corr/123'],
      ['non-ASCII letters', 'corré'],
      ['a control character', 'corr\u0000123'],
    ])('generates a UUID instead of a value with %s', (_label, value) => {
      const id = resolveCorrelationId({ correlationId: value });
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    });
  });

  it('takes the first entry of array-valued headers', () => {
    const id = resolveCorrelationId({
      traceparent: [
        '00-11111111111111111111111111111111-2222222222222222-01',
        '00-99999999999999999999999999999999-8888888888888888-01',
      ],
    });
    expect(id).toBe('11111111111111111111111111111111');
  });

  it('produces distinct ids on successive empty calls', () => {
    const a = resolveCorrelationId({});
    const b = resolveCorrelationId({});
    expect(a).not.toBe(b);
  });
});
