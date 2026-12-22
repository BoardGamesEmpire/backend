import { createHash } from 'node:crypto';
import { analyticsRecipientId } from './analytics-recipient-id';

describe('analyticsRecipientId (#49)', () => {
  const id = analyticsRecipientId('demo-analytics', ['a.example.test', 'b.example.test']);

  it('is the first 32 hex characters of the hash of the slug and hosts', () => {
    const digest = createHash('sha256')
      .update(JSON.stringify(['demo-analytics', ['a.example.test', 'b.example.test']]))
      .digest('hex');

    expect(id).toBe(digest.slice(0, 32));
    expect(id).toMatch(/^[0-9a-f]{32}$/);
  });

  it.each([
    ['another order', ['b.example.test', 'a.example.test']],
    ['another case', ['A.Example.Test', 'b.example.TEST']],
    ['a host listed twice', ['a.example.test', 'b.example.test', 'A.example.test']],
  ])('is the same for %s of the same hosts', (_case, hosts) => {
    expect(analyticsRecipientId('demo-analytics', hosts)).toBe(id);
  });

  it.each([
    ['another host', 'demo-analytics', ['a.example.test', 'c.example.test']],
    ['an added host', 'demo-analytics', ['a.example.test', 'b.example.test', 'c.example.test']],
    ['a removed host', 'demo-analytics', ['a.example.test']],
    ['another slug', 'other-analytics', ['a.example.test', 'b.example.test']],
  ])('changes for %s', (_case, slug, hosts) => {
    expect(analyticsRecipientId(slug, hosts)).not.toBe(id);
  });
});
