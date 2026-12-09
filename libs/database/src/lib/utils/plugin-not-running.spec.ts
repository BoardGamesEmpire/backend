import { PluginNotRunningReason } from '../client';
import { PLUGIN_LOAD_STALE_MS } from './plugin-load';
import { listNotRunning } from './plugin-not-running';

/**
 * The query's own filter against Postgres is pinned by the api e2e
 * `plugin-not-running.spec.ts`; these pin what the function does around it.
 */
describe('listNotRunning (#197)', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  const installedAt = new Date('2026-12-01T00:00:00Z');
  const findMany = jest.fn();
  const db = { pluginProcessLoad: { findMany } } as unknown as Parameters<typeof listNotRunning>[0];
  const reason = PluginNotRunningReason.SeparateProcessUnavailable;

  beforeEach(() => findMany.mockReset());

  it('asks nothing for an empty list', async () => {
    await expect(listNotRunning(db, [], now)).resolves.toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
  });

  it('asks once for the whole list: each install, a reason, and a heartbeat the sweep still honours', async () => {
    findMany.mockResolvedValue([]);

    await listNotRunning(
      db,
      [
        { slug: 'a', installedAt },
        { slug: 'b', installedAt },
      ],
      now,
    );

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { slug: 'a', installedAt },
            { slug: 'b', installedAt },
          ],
          notRunningReason: { not: null },
          heartbeatAt: { gt: new Date(now.getTime() - PLUGIN_LOAD_STALE_MS) },
        },
      }),
    );
  });

  it('keeps one entry per process role, however many processes of it wrote a record', async () => {
    findMany.mockResolvedValue([
      { slug: 'a', processRole: 'api', notRunningReason: reason },
      { slug: 'a', processRole: 'coordinator', notRunningReason: reason },
      { slug: 'a', processRole: 'coordinator', notRunningReason: reason },
    ]);

    const notRunning = await listNotRunning(db, [{ slug: 'a', installedAt }], now);

    expect(notRunning.get('a')).toEqual([
      { processRole: 'api', reason },
      { processRole: 'coordinator', reason },
    ]);
  });

  it('leaves out a record whose process role is not one that loads plugins (#197)', async () => {
    findMany.mockResolvedValue([
      { slug: 'a', processRole: 'gateway-worker', notRunningReason: reason },
      { slug: 'a', processRole: 'coordinator', notRunningReason: reason },
    ]);

    const notRunning = await listNotRunning(db, [{ slug: 'a', installedAt }], now);

    expect(notRunning.get('a')).toEqual([{ processRole: 'coordinator', reason }]);
  });
});
