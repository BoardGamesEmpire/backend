import type { PluginArtifact } from '@bge/database';
import { Prisma } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { buildPluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import type { AdvisoryCheckResult } from '../advisory/npm-advisory.client';
import { PLUGIN_ARTIFACT_TTL_MS, PluginArtifactStore, readStoredAdvisoryCheck } from './plugin-artifact.store';

describe('PluginArtifactStore (#1094)', () => {
  let db: MockDatabaseService;
  let store: PluginArtifactStore;
  const sha256 = buildPluginArtifactSha256('a');
  const now = new Date('2026-11-05T12:00:00.000Z');
  const expiresAt = new Date(now.getTime() + PLUGIN_ARTIFACT_TTL_MS);

  const finding = {
    advisoryUrl: 'https://github.com/advisories/GHSA-x',
    packageName: 'lodash',
    severity: 'high' as const,
    title: 'T',
    version: '4.17.15',
  };
  const checked: AdvisoryCheckResult = { outcome: 'Checked', findings: [finding] };
  const startedAt = new Date(now.getTime() - 5_000);

  const row = (overrides: Partial<PluginArtifact> = {}): PluginArtifact => ({
    sha256,
    slug: 'demo',
    version: '1.0.0',
    compressedBytes: 1234,
    url: null,
    registrySlug: null,
    receivedById: null,
    receivedAt: now,
    expiresAt,
    advisoryOutcome: 'Checked',
    advisoryCheckedAt: now,
    advisoryCompletedAt: now,
    advisoryFailure: null,
    advisoryUpstreamStatus: null,
    advisoryFindings: [finding],
    ...overrides,
  });

  beforeEach(() => {
    db = createMockDatabaseService();
    store = new PluginArtifactStore(db as never);
  });

  it('an artifact expires 7 days after it is received (#1094)', () => {
    expect(PLUGIN_ARTIFACT_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  describe('recordReceived', () => {
    const received = {
      sha256,
      slug: 'demo',
      version: '1.0.0',
      compressedBytes: 1234,
      url: 'https://example.test/demo.tgz',
      registrySlug: 'official',
      receivedById: 'user-1',
    };
    const input = { ...received, advisoryCheck: checked, advisoryStartedAt: startedAt };

    it('the first post creates the row with every field and an expiry a week out (#1094)', async () => {
      db.pluginArtifact.upsert.mockResolvedValue(row());

      await store.recordReceived(input, now);

      expect(db.pluginArtifact.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { sha256 },
          create: {
            ...received,
            receivedAt: now,
            expiresAt,
            advisoryOutcome: 'Checked',
            advisoryCheckedAt: now,
            advisoryCompletedAt: now,
            advisoryFailure: null,
            advisoryUpstreamStatus: null,
            advisoryFindings: [finding],
          },
        }),
      );
    });

    // The upsert leaves an existing row's result alone, so that a slow check
    // never replaces a newer one (#1095).
    it('posting again replaces the result under the recheck guard (#1095)', async () => {
      const older = row({ advisoryCheckedAt: new Date(now.getTime() - 60_000) });
      const replaced = row({ advisoryOutcome: 'Failed', advisoryFailure: 'Timeout', advisoryFindings: null });
      db.pluginArtifact.upsert.mockResolvedValue(older);
      db.pluginArtifact.updateMany.mockResolvedValue({ count: 1 });
      db.pluginArtifact.findFirst.mockResolvedValue(replaced);

      const advisoryCheck: AdvisoryCheckResult = { outcome: 'Failed', failure: 'Timeout', upstreamStatus: null };

      await expect(store.recordReceived({ ...input, advisoryCheck }, now)).resolves.toBe(replaced);

      expect(db.pluginArtifact.updateMany).toHaveBeenCalledWith({
        where: { sha256, expiresAt: { gt: now }, advisoryCheckedAt: { lte: startedAt } },
        data: {
          advisoryOutcome: 'Failed',
          advisoryCheckedAt: now,
          advisoryFailure: 'Timeout',
          advisoryUpstreamStatus: null,
          advisoryFindings: Prisma.DbNull,
        },
      });
    });

    it('answers the upserted row when it is gone before the result is written (#1095)', async () => {
      const older = row({ advisoryCheckedAt: new Date(now.getTime() - 60_000) });
      db.pluginArtifact.upsert.mockResolvedValue(older);
      db.pluginArtifact.updateMany.mockResolvedValue({ count: 0 });
      db.pluginArtifact.findFirst.mockResolvedValue(null);

      await expect(store.recordReceived(input, now)).resolves.toBe(older);
    });

    it('posting again moves the expiry, the link and the sender (#1094)', async () => {
      const again = {
        ...input,
        url: 'https://mirror.example.test/demo.tgz',
        registrySlug: 'mirror-registry',
        receivedById: 'user-2',
      };
      db.pluginArtifact.upsert.mockResolvedValue(row());

      await store.recordReceived(again, now);

      const [{ update }] = db.pluginArtifact.upsert.mock.calls[0] as [{ update: Record<string, unknown> }];
      expect(update).toEqual({
        expiresAt,
        url: 'https://mirror.example.test/demo.tgz',
        registrySlug: 'mirror-registry',
        receivedById: 'user-2',
        receivedAt: now,
      });
    });

    // The installer and the stager copy the row's registry onto the plugin,
    // and the update check reads it there. A registry vouched for these bytes,
    // so a later post of them by link or upload keeps that provenance (#1097).
    it('a post with no registry keeps the registry an earlier receipt recorded (#1097)', async () => {
      db.pluginArtifact.upsert.mockResolvedValue(row());

      await store.recordReceived({ ...input, registrySlug: null }, now);

      const [{ create, update }] = db.pluginArtifact.upsert.mock.calls[0] as [
        { create: Record<string, unknown>; update: Record<string, unknown> },
      ];
      expect(create['registrySlug']).toBeNull();
      expect(update).not.toHaveProperty('registrySlug');
    });
  });

  describe('recordAdvisoryCheck (#1095)', () => {
    it('writes a live row, leaving its expiry alone (#1095)', async () => {
      const written = row();
      db.pluginArtifact.updateMany.mockResolvedValue({ count: 1 });
      db.pluginArtifact.findFirst.mockResolvedValue(written);

      await expect(store.recordAdvisoryCheck(sha256, checked, startedAt, now)).resolves.toBe(written);

      expect(db.pluginArtifact.updateMany).toHaveBeenCalledWith({
        where: {
          sha256,
          expiresAt: { gt: now },
          OR: [{ advisoryCompletedAt: null }, { advisoryCompletedAt: { lte: startedAt } }],
        },
        data: {
          advisoryOutcome: 'Checked',
          advisoryCheckedAt: now,
          advisoryCompletedAt: now,
          advisoryFailure: null,
          advisoryUpstreamStatus: null,
          advisoryFindings: [finding],
        },
      });
      expect(db.pluginArtifact.findFirst).toHaveBeenCalledWith({ where: { sha256, expiresAt: { gt: now } } });
    });

    it('a failed result is written only over one older than its check (#1095)', async () => {
      db.pluginArtifact.updateMany.mockResolvedValue({ count: 1 });
      db.pluginArtifact.findFirst.mockResolvedValue(row());

      await store.recordAdvisoryCheck(
        sha256,
        { outcome: 'Failed', failure: 'Timeout', upstreamStatus: null },
        startedAt,
        now,
      );

      expect(db.pluginArtifact.updateMany.mock.calls[0]?.[0]).toHaveProperty('where', {
        sha256,
        expiresAt: { gt: now },
        advisoryCheckedAt: { lte: startedAt },
      });
    });

    it.each<[string, AdvisoryCheckResult, string | null, number | null]>([
      ['NoLockfile', { outcome: 'NoLockfile' }, null, null],
      ['NothingToCheck', { outcome: 'NothingToCheck' }, null, null],
      ['Failed', { outcome: 'Failed', failure: 'UpstreamStatus', upstreamStatus: 503 }, 'UpstreamStatus', 503],
    ])('clears the findings of an earlier result on %s (#1095)', async (outcome, result, failure, status) => {
      db.pluginArtifact.updateMany.mockResolvedValue({ count: 1 });
      db.pluginArtifact.findFirst.mockResolvedValue(row());

      await store.recordAdvisoryCheck(sha256, result, startedAt, now);

      expect(db.pluginArtifact.updateMany.mock.calls[0]?.[0]).toMatchObject({
        data: {
          advisoryOutcome: outcome,
          advisoryFailure: failure,
          advisoryUpstreamStatus: status,
          advisoryFindings: Prisma.DbNull,
        },
      });
    });

    it('keeps an empty list of findings apart from none (#1095)', async () => {
      db.pluginArtifact.updateMany.mockResolvedValue({ count: 1 });
      db.pluginArtifact.findFirst.mockResolvedValue(row());

      await store.recordAdvisoryCheck(sha256, { outcome: 'Checked', findings: [] }, startedAt, now);

      expect(db.pluginArtifact.updateMany.mock.calls[0]?.[0]).toMatchObject({ data: { advisoryFindings: [] } });
    });

    /** A guard condition as the store writes them, against one row. */
    const matches = (stored: PluginArtifact, where: Prisma.PluginArtifactWhereInput): boolean =>
      Object.entries(where).every(([key, condition]) => {
        if (key === 'OR') {
          return (condition as Prisma.PluginArtifactWhereInput[]).some((arm) => matches(stored, arm));
        }

        const value = stored[key as keyof PluginArtifact];
        if (typeof condition !== 'object' || condition === null) {
          return value === condition;
        }

        const { gt, lte } = condition as { gt?: Date; lte?: Date };

        return (gt === undefined || (value as Date) > gt) && (lte === undefined || (value as Date) <= lte);
      });

    /** A database that holds one row, and writes it only when the guard matches. */
    const holding = (stored: PluginArtifact): void => {
      let current = stored;
      db.pluginArtifact.upsert.mockImplementation((async () => current) as never);
      db.pluginArtifact.findFirst.mockImplementation((async () => current) as never);
      db.pluginArtifact.updateMany.mockImplementation((async ({ where, data }: Prisma.PluginArtifactUpdateManyArgs) => {
        if (!matches(current, where ?? {})) {
          return { count: 0 };
        }

        current = { ...current, ...(data as Partial<PluginArtifact>) };

        return { count: 1 };
      }) as never);
    };

    const after = new Date(startedAt.getTime() + 1_000);
    const timedOut: AdvisoryCheckResult = { outcome: 'Failed', failure: 'Timeout', upstreamStatus: null };
    const failedSince = () =>
      row({
        advisoryCheckedAt: after,
        advisoryCompletedAt: null,
        advisoryOutcome: 'Failed',
        advisoryFailure: 'Timeout',
        advisoryFindings: null,
      });

    it.each<[string, AdvisoryCheckResult]>([
      ['Checked', checked],
      ['NoLockfile', { outcome: 'NoLockfile' }],
      ['NothingToCheck', { outcome: 'NothingToCheck' }],
    ])('a %s result replaces a failure stored after its check began (#1095)', async (outcome, result) => {
      holding(failedSince());

      const stored = await store.recordAdvisoryCheck(sha256, result, startedAt, now);

      expect(stored).toMatchObject({ advisoryOutcome: outcome, advisoryFailure: null, advisoryCheckedAt: now });
    });

    it.each([
      ['a completed result', row({ advisoryCheckedAt: after, advisoryCompletedAt: after })],
      ['a failure', failedSince()],
    ])('a failed result does not replace %s stored after its check began (#1095)', async (_label, newer) => {
      holding(newer);

      await expect(store.recordAdvisoryCheck(sha256, timedOut, startedAt, now)).resolves.toEqual(newer);
    });

    it('a completed result does not replace a completed one stored after its check began (#1095)', async () => {
      const newer = row({ advisoryCheckedAt: after, advisoryCompletedAt: after });
      holding(newer);

      await expect(
        store.recordAdvisoryCheck(sha256, { outcome: 'Checked', findings: [] }, startedAt, now),
      ).resolves.toEqual(newer);
    });

    // Four overlapping checks: the slowest began first and found nothing, a
    // later one found a problem, and one after that timed out. The failure must
    // not open the way for the first one's older answer.
    it('a failure in between does not let a check replace an answer stored after it began (#1095)', async () => {
      const at = (seconds: number) => new Date(startedAt.getTime() + seconds * 1_000);
      holding(row({ advisoryCheckedAt: startedAt, advisoryCompletedAt: startedAt, advisoryFindings: [] }));

      await store.recordAdvisoryCheck(sha256, checked, at(1), at(2));
      const failed = await store.recordAdvisoryCheck(sha256, timedOut, at(2), at(3));
      expect(failed).toMatchObject({ advisoryOutcome: 'Failed', advisoryCompletedAt: at(2) });

      await expect(
        store.recordAdvisoryCheck(sha256, { outcome: 'Checked', findings: [] }, startedAt, at(4)),
      ).resolves.toEqual(failed);

      // One that began after the last answer still replaces the failure.
      await expect(store.recordAdvisoryCheck(sha256, checked, at(2), at(5))).resolves.toMatchObject({
        advisoryOutcome: 'Checked',
        advisoryFindings: [finding],
      });
    });

    it('a post of a row that is there already replaces a newer failure with what its check found (#1095)', async () => {
      holding(failedSince());

      const stored = await store.recordReceived(
        {
          sha256,
          slug: 'demo',
          version: '1.0.0',
          compressedBytes: 1234,
          url: null,
          registrySlug: null,
          receivedById: 'user-1',
          advisoryCheck: checked,
          advisoryStartedAt: startedAt,
        },
        now,
      );

      expect(stored).toMatchObject({ advisoryOutcome: 'Checked', advisoryFindings: [finding] });
    });

    it('a post replaces a failure another post stored in the same millisecond (#1095)', async () => {
      holding({ ...failedSince(), advisoryCheckedAt: now });

      const stored = await store.recordReceived(
        {
          sha256,
          slug: 'demo',
          version: '1.0.0',
          compressedBytes: 1234,
          url: null,
          registrySlug: null,
          receivedById: 'user-1',
          advisoryCheck: checked,
          advisoryStartedAt: startedAt,
        },
        now,
      );

      expect(stored).toMatchObject({ advisoryOutcome: 'Checked', advisoryFindings: [finding] });
    });

    it('answers null when there is no live row (#1095)', async () => {
      db.pluginArtifact.updateMany.mockResolvedValue({ count: 0 });
      db.pluginArtifact.findFirst.mockResolvedValue(null);

      await expect(store.recordAdvisoryCheck(sha256, checked, startedAt, now)).resolves.toBeNull();
    });
  });

  describe('readStoredAdvisoryCheck (#1095)', () => {
    it('reads the columns back (#1095)', () => {
      expect(readStoredAdvisoryCheck(row())).toEqual({
        checkedAt: now,
        failure: null,
        findings: [finding],
        outcome: 'Checked',
        upstreamStatus: null,
      });
    });

    it('keeps no findings apart from none found (#1095)', () => {
      expect(readStoredAdvisoryCheck(row({ advisoryFindings: [] })).findings).toEqual([]);
      expect(
        readStoredAdvisoryCheck(row({ advisoryOutcome: 'NoLockfile', advisoryFindings: null })).findings,
      ).toBeNull();
    });

    it.each([
      ['an object', {}],
      ['a finding with a field missing', [{ ...finding, packageName: undefined }]],
      ['an unknown severity', [{ ...finding, severity: 'severe' }]],
    ])('throws on %s where findings belong (#1095)', (_label, advisoryFindings) => {
      expect(() => readStoredAdvisoryCheck(row({ advisoryFindings: advisoryFindings as never }))).toThrow(sha256);
    });
  });

  describe('findLive', () => {
    it('reads only a row that has not expired (#1094)', async () => {
      db.pluginArtifact.findFirst.mockResolvedValue(null);

      await expect(store.findLive(sha256, now)).resolves.toBeNull();
      expect(db.pluginArtifact.findFirst).toHaveBeenCalledWith({ where: { sha256, expiresAt: { gt: now } } });
    });
  });

  describe('refreshForInstall', () => {
    it('refreshing an expired artifact finds nothing (#1094)', async () => {
      db.pluginArtifact.updateMany.mockResolvedValue({ count: 0 });

      await expect(store.refreshForInstall(sha256, now)).resolves.toBeNull();

      expect(db.pluginArtifact.updateMany).toHaveBeenCalledWith({
        where: { sha256, expiresAt: { gt: now } },
        data: { expiresAt },
      });
      expect(db.pluginArtifact.findUnique).not.toHaveBeenCalled();
    });

    it('a live artifact is refreshed and read back (#1094)', async () => {
      const found = row();
      db.pluginArtifact.updateMany.mockResolvedValue({ count: 1 });
      db.pluginArtifact.findUnique.mockResolvedValue(found);

      await expect(store.refreshForInstall(sha256, now)).resolves.toBe(found);
      expect(db.pluginArtifact.findUnique).toHaveBeenCalledWith({ where: { sha256 } });
    });
  });

  describe('remove', () => {
    it('deletes by checksum and tolerates a missing row (#1094)', async () => {
      db.pluginArtifact.deleteMany.mockResolvedValue({ count: 0 });

      await expect(store.remove(sha256)).resolves.toBeUndefined();
      expect(db.pluginArtifact.deleteMany).toHaveBeenCalledWith({ where: { sha256 } });
    });

    it('deletes only the row it was read as, when told its expiry (#1180)', async () => {
      db.pluginArtifact.deleteMany.mockResolvedValue({ count: 0 });
      const expiresAt = new Date('2026-11-12T12:00:00.000Z');

      await expect(store.remove(sha256, expiresAt)).resolves.toBeUndefined();

      expect(db.pluginArtifact.deleteMany).toHaveBeenCalledWith({ where: { sha256, expiresAt } });
    });
  });

  describe('removeExpired', () => {
    it('deletes every row whose expiry has come, the instant itself included, and says how many (#1094)', async () => {
      db.pluginArtifact.deleteMany.mockResolvedValue({ count: 2 });

      await expect(store.removeExpired(now)).resolves.toBe(2);
      // `lte`, where findLive and refreshForInstall read `gt`: the three agree
      // on the instant a row expires.
      expect(db.pluginArtifact.deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lte: now } } });
    });
  });
});
