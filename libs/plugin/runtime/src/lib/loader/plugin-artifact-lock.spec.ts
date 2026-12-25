import type { Prisma } from '@bge/database';
import { createMockDatabaseService, rawQueryText } from '@bge/testing';
import { buildPluginArtifactSha256 as sha } from '@boardgamesempire/plugin-contract';
import {
  lockPluginArtifact,
  PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS,
  pluginArtifactLockName,
} from './plugin-artifact-lock';

describe('lockPluginArtifact (#1180)', () => {
  it('takes the advisory lock named for the checksum (#1180)', async () => {
    const db = createMockDatabaseService();

    await lockPluginArtifact(db as unknown as Prisma.TransactionClient, sha('a'));

    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    const [query, name] = db.$executeRaw.mock.calls[0] as unknown as [unknown, string];
    expect(rawQueryText(query)).toBe('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))');
    expect(name).toBe(`bge:plugin-artifact:${'a'.repeat(64)}`);
  });

  it('names a lock of its own for each checksum (#1180)', () => {
    expect(pluginArtifactLockName(sha('a'))).not.toBe(pluginArtifactLockName(sha('b')));
  });

  it("leaves slow storage longer than Prisma's five seconds, and is bounded (#1180)", () => {
    expect(PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS).toBe(30_000);
  });
});
