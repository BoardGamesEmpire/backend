import { Logger } from '@nestjs/common';
import { secretNamesAfter, secretStatusAfterCommit, secretTimestampsOf, sentSecretChanges } from './sent-secrets';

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

  describe('secretTimestampsOf', () => {
    it("names each set secret with its ISO time and leaves an unset one out, so a write's status and its event agree from one read", () => {
      expect(
        secretTimestampsOf([
          { name: 'apiKey', set: true, updatedAt: new Date('2026-12-05T10:00:00.000Z') },
          { name: 'webhookUrl', set: false, updatedAt: null },
        ]),
      ).toEqual({ apiKey: '2026-12-05T10:00:00.000Z' });
    });
  });

  describe('secretStatusAfterCommit', () => {
    const logger = new Logger('spec');

    afterEach(() => jest.restoreAllMocks());

    it('answers the status the read answers', async () => {
      const status = [{ name: 'apiKey', set: false, updatedAt: null }];

      await expect(secretStatusAfterCommit(logger, 'demo-sink', () => Promise.resolve(status))).resolves.toBe(status);
    });

    it('answers null and logs the slug when the read fails, since the write it describes has already committed (#581)', async () => {
      const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      await expect(
        secretStatusAfterCommit(logger, 'demo-sink', () => Promise.reject(new Error('connection lost'))),
      ).resolves.toBeNull();
      expect(error).toHaveBeenCalledWith(expect.stringContaining("'demo-sink'"), expect.any(String));
      expect(error.mock.calls[0][0]).toContain('connection lost');
    });

    it('answers null for a read that throws before it returns a promise', async () => {
      jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      await expect(
        secretStatusAfterCommit(logger, 'demo-sink', () => {
          throw new Error('stored manifest failed re-validation');
        }),
      ).resolves.toBeNull();
    });
  });
});
