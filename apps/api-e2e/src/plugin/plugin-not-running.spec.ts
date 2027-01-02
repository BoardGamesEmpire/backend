import type { Prisma } from '@bge/database';
import { hasLivePluginLoad, listNotRunning, PLUGIN_LOAD_STALE_MS, PluginNotRunningReason } from '@bge/database';
import { randomUUID } from 'node:crypto';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { INSTALLED_SHA256 } from './plugin-row-fixtures';

/**
 * A process's own account of a plugin it is not running, read from the plugin
 * load records in Postgres (#197). A process that loads a plugin's category
 * but can't run its execution mode writes a record that is never ready and
 * names the reason, and keeps its heartbeat fresh. The inventory reads those
 * records through `listNotRunning`; the readers that ask whether a plugin is
 * loaded (`hasLivePluginLoad`) must read the same record as not loaded.
 *
 * No plugin row is needed: the records carry the slug and the install's
 * `installedAt` and have no foreign key.
 */
describe('plugin load records of a plugin a process skipped (#197)', () => {
  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  /** The processes the records below name, so each test removes what it wrote. */
  const processIds: string[] = [];

  afterEach(async () => {
    await db.client.pluginProcessLoad.deleteMany({ where: { processId: { in: processIds.splice(0) } } });
  });

  afterAll(async () => {
    await db.close();
  });

  const now = new Date();
  const installedAt = new Date('2026-12-01T00:00:00.000Z');
  const ago = (ms: number): Date => new Date(now.getTime() - ms);

  /** A record of a skip: not ready, with a reason and a fresh heartbeat, unless it says otherwise. */
  const skipRecord = (
    slug: string,
    overrides: Partial<Prisma.PluginProcessLoadUncheckedCreateInput> = {},
  ): Prisma.PluginProcessLoadUncheckedCreateInput => {
    const processId = `process-${randomUUID()}`;
    processIds.push(processId);

    return {
      processId,
      processRole: 'coordinator',
      slug,
      sha256: INSTALLED_SHA256,
      installedAt,
      ready: false,
      notRunningReason: PluginNotRunningReason.SeparateProcessUnavailable,
      heartbeatAt: ago(60_000),
      ...overrides,
    };
  };

  it('reports a fresh skip and ignores a stale one or one from an older install (#197)', async () => {
    const fresh = `e2e.skipped-${randomUUID()}`;
    const stale = `stale-${randomUUID()}`;
    const reinstalled = `reinstalled-${randomUUID()}`;
    const loading = `loading-${randomUUID()}`;
    await db.client.pluginProcessLoad.createMany({
      data: [
        skipRecord(fresh),
        // A second process of the same role skipped it too: still one entry.
        skipRecord(fresh),
        skipRecord(fresh, { processRole: 'api' }),
        // Its process died without cleaning up; the sweep no longer honours it.
        skipRecord(stale, { heartbeatAt: ago(PLUGIN_LOAD_STALE_MS) }),
        // Written for the install before a reinstall.
        skipRecord(reinstalled, { installedAt: new Date('2026-11-01T00:00:00.000Z') }),
        // A load under way or failed names no reason.
        skipRecord(loading, { notRunningReason: null }),
      ],
    });

    const notRunning = await listNotRunning(
      db.client,
      [fresh, stale, reinstalled, loading].map((slug) => ({ slug, installedAt })),
      now,
    );

    expect(Object.fromEntries(notRunning)).toEqual({
      [fresh]: [
        { processRole: 'api', reason: PluginNotRunningReason.SeparateProcessUnavailable },
        { processRole: 'coordinator', reason: PluginNotRunningReason.SeparateProcessUnavailable },
      ],
    });
  });

  it('hasLivePluginLoad is false for a skipped row (#197)', async () => {
    const slug = `e2e.skipped-${randomUUID()}`;
    await db.client.pluginProcessLoad.create({ data: skipRecord(slug) });

    await expect(hasLivePluginLoad(db.client, { slug, installedAt }, 'coordinator', now)).resolves.toBe(false);
  });
});
