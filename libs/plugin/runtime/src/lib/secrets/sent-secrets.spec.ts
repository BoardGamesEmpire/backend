import { secretNamesAfter, sentSecretChanges } from './sent-secrets';

describe('sent plugin secrets (#581)', () => {
  describe('sentSecretChanges', () => {
    it('answers null for a write that sends no secret, left out or an empty map', () => {
      expect(sentSecretChanges(undefined)).toBeNull();
      expect(sentSecretChanges({})).toBeNull();
    });

    it('passes strings and nulls through as the changes to write', () => {
      expect(sentSecretChanges({ apiKey: 'k-1', webhookUrl: null })).toEqual({ apiKey: 'k-1', webhookUrl: null });
    });

    it('throws for a value validation should have refused, naming the secret and never the value', () => {
      const write = () => sentSecretChanges({ apiKey: 5 });

      expect(write).toThrow(TypeError);
      expect(write).toThrow(/'apiKey'/);
      expect(write).not.toThrow(/5/);
    });
  });

  describe('secretNamesAfter', () => {
    it('adds each name the write sets and drops each it clears', () => {
      const held = new Set(['apiKey', 'token']);

      expect([...secretNamesAfter(held, { webhookUrl: 'https://hook.test', token: null })].sort()).toEqual([
        'apiKey',
        'webhookUrl',
      ]);
    });

    it('answers the names held when the write sends none', () => {
      const held = new Set(['apiKey']);

      expect(secretNamesAfter(held, null)).toBe(held);
    });

    it('leaves the names it was given alone', () => {
      const held = new Set(['apiKey']);

      secretNamesAfter(held, { apiKey: null });

      expect([...held]).toEqual(['apiKey']);
    });
  });
});
