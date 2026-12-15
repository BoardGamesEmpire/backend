import type { LiveSubscriber } from '@bge/live';
import { randomUUID } from 'node:crypto';
import type { GameImportStatusService } from '../services/import-status.service';
import { ImportBatchLiveTopic } from './import-batch.live-topic';

const SUBSCRIBER = { actor: { type: 'user' }, sessionId: 's1', userId: 'u1' } as unknown as LiveSubscriber;

describe('ImportBatchLiveTopic (#1541)', () => {
  let isBatchReadable: jest.Mock;
  let topic: ImportBatchLiveTopic;

  beforeEach(() => {
    isBatchReadable = jest.fn();
    topic = new ImportBatchLiveTopic({ isBatchReadable } as unknown as GameImportStatusService);
  });

  describe('parse', () => {
    it("takes the batch id from `import:<uuid>`, the id REST's batch route takes", () => {
      const batchId = randomUUID();

      expect(topic.parse(`import:${batchId}`)).toEqual({ batchId });
    });

    it.each([
      ['an id that is no uuid', 'import:not-a-uuid'],
      ['no id', 'import:'],
      ['another type', `game:${randomUUID()}`],
      ['a suffix after the id', `import:${randomUUID()}:x`],
    ])('returns null, never throws, for %s', (_name, liveTopic) => {
      expect(topic.parse(liveTopic)).toBeNull();
    });
  });

  describe('authorize', () => {
    it('allows a subscriber who can read the batch, with no state to send', async () => {
      isBatchReadable.mockResolvedValue(true);

      await expect(topic.authorize(SUBSCRIBER, { batchId: 'b1' })).resolves.toEqual({ allowed: true, state: null });
      expect(isBatchReadable).toHaveBeenCalledWith('b1');
    });

    it('refuses as not-found when the batch is unknown or unreadable, so a refusal tells nothing about which', async () => {
      isBatchReadable.mockResolvedValue(false);

      await expect(topic.authorize(SUBSCRIBER, { batchId: 'b1' })).resolves.toEqual({
        allowed: false,
        refusal: 'not-found',
      });
    });
  });

  it('has no domain event that changes who may follow it', () => {
    expect(topic.name).toBe('import');
    expect(topic.affectedBy).toEqual([]);
  });
});
