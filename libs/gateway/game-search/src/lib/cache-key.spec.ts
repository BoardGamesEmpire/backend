import { hashedKeyPart } from './cache-key';

describe('hashedKeyPart', () => {
  it('gives a key part of one length whatever the text holds (#1969)', () => {
    expect(hashedKeyPart('catan')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashedKeyPart('x'.repeat(100_000))).toHaveLength(64);
    expect(hashedKeyPart('catan')).not.toBe(hashedKeyPart('Catan'));
  });

  it('leaves a part that was not sent empty, apart from every text (#1969)', () => {
    expect(hashedKeyPart(undefined)).toBe('');
    expect(hashedKeyPart('')).toBe('');
  });
});
