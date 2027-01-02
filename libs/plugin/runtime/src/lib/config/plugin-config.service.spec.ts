import type { DatabaseService, Plugin } from '@bge/database';
import { PluginCategory, PluginScope } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { Logger } from '@nestjs/common';
import type { PluginConfigEventsService, PluginConfigReloadHandler } from './plugin-config-events.service';
import { PluginConfigService } from './plugin-config.service';

const makePluginRow = (overrides: Partial<Plugin> = {}): Plugin =>
  ({
    id: 'plugin-1',
    slug: 'acme.demo-sink',
    version: '1.0.0',
    category: PluginCategory.FeedbackSink,
    scope: PluginScope.Server,
    enabled: true,
    manifestJson: {},
    config: {},
    loadFailed: false,
    loadError: null,
    uninstalledAt: null,
    ...overrides,
  }) as Plugin;

describe('PluginConfigService', () => {
  let db: MockDatabaseService;
  let events: jest.Mocked<Pick<PluginConfigEventsService, 'subscribe' | 'publish'>>;
  let service: PluginConfigService;

  beforeEach(() => {
    db = createMockDatabaseService();
    events = {
      subscribe: jest.fn().mockResolvedValue(async () => undefined),
      publish: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<Pick<PluginConfigEventsService, 'subscribe' | 'publish'>>;

    service = new PluginConfigService(db as unknown as DatabaseService, events as unknown as PluginConfigEventsService);
  });

  describe('prime / snapshotFor', () => {
    it('serves the primed snapshot', () => {
      service.prime('acme.demo-sink', { apiKey: 'k', batchSize: 10 });

      expect(service.snapshotFor('acme.demo-sink')).toEqual({ apiKey: 'k', batchSize: 10 });
    });

    it('returns a frozen snapshot — downstream mutation throws in strict mode', () => {
      service.prime('acme.demo-sink', { apiKey: 'k' });
      const snapshot = service.snapshotFor('acme.demo-sink');

      expect(Object.isFrozen(snapshot)).toBe(true);
    });

    it('deep-freezes nested objects and arrays, not just the top level', () => {
      service.prime('acme.demo-sink', { nested: { deep: { value: 1 } }, list: [{ item: 1 }] });
      const snapshot = service.snapshotFor('acme.demo-sink') as {
        list: { item: number }[];
        nested: { deep: { value: number } };
      };

      expect(Object.isFrozen(snapshot.nested)).toBe(true);
      expect(Object.isFrozen(snapshot.nested.deep)).toBe(true);
      expect(Object.isFrozen(snapshot.list)).toBe(true);
      expect(Object.isFrozen(snapshot.list[0])).toBe(true);
    });

    it('clones the source: mutating the original row object cannot alter a live snapshot', () => {
      const source = { nested: { value: 'original' } };
      service.prime('acme.demo-sink', source);

      source.nested.value = 'mutated';

      expect(service.snapshotFor('acme.demo-sink')).toEqual({ nested: { value: 'original' } });
    });

    it('serves the frozen empty config for an unknown slug', () => {
      const snapshot = service.snapshotFor('never-primed');

      expect(snapshot).toEqual({});
      expect(Object.isFrozen(snapshot)).toBe(true);
    });

    it('normalizes a non-object config to the empty snapshot rather than serving a scalar', () => {
      service.prime('acme.demo-sink', 'oops');

      expect(service.snapshotFor('acme.demo-sink')).toEqual({});
    });

    it('normalizes an array config to the empty snapshot and reports it as an array, not an object', () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      try {
        service.prime('acme.demo-sink', ['a', 'b']);

        expect(service.snapshotFor('acme.demo-sink')).toEqual({});
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('(got array)'));
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('normalizes a null config and reports it as null', () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      try {
        service.prime('acme.demo-sink', null);

        expect(service.snapshotFor('acme.demo-sink')).toEqual({});
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('(got null)'));
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('evict', () => {
    it('drops the snapshot and removes the slug from the interval backstop', async () => {
      service.prime('acme.demo-sink', { apiKey: 'k' });

      service.evict('acme.demo-sink');

      expect(service.snapshotFor('acme.demo-sink')).toEqual({});
      await service.refreshOnInterval();
      expect(db.plugin.findUnique).not.toHaveBeenCalled();
    });

    it('is a no-op for an unknown slug', () => {
      expect(() => service.evict('never-primed')).not.toThrow();
    });
  });

  describe('refresh', () => {
    it('swaps the snapshot from the DB row', async () => {
      service.prime('acme.demo-sink', { apiKey: 'old' });
      db.plugin.findUnique.mockResolvedValue(makePluginRow({ config: { apiKey: 'new' } }));

      await service.refresh('acme.demo-sink');

      expect(db.plugin.findUnique).toHaveBeenCalledWith({
        where: { slug: 'acme.demo-sink' },
        select: { config: true, uninstalledAt: true },
      });
      expect(service.snapshotFor('acme.demo-sink')).toEqual({ apiKey: 'new' });
    });

    it('drops the snapshot when the plugin row no longer exists', async () => {
      service.prime('acme.demo-sink', { apiKey: 'old' });
      db.plugin.findUnique.mockResolvedValue(null);

      await service.refresh('acme.demo-sink');

      expect(service.snapshotFor('acme.demo-sink')).toEqual({});
    });

    it('drops the snapshot for a tombstoned plugin — the row outlives the uninstall, the config must not', async () => {
      service.prime('acme.demo-sink', { apiKey: 'old' });
      db.plugin.findUnique.mockResolvedValue(
        makePluginRow({ config: { apiKey: 'old' }, uninstalledAt: new Date('2026-08-16T00:00:00Z') }),
      );

      await service.refresh('acme.demo-sink');

      expect(service.snapshotFor('acme.demo-sink')).toEqual({});
    });

    it('retains the prior snapshot when the DB read fails', async () => {
      service.prime('acme.demo-sink', { apiKey: 'old' });
      db.plugin.findUnique.mockRejectedValue(new Error('db down'));

      await service.refresh('acme.demo-sink');

      expect(service.snapshotFor('acme.demo-sink')).toEqual({ apiKey: 'old' });
    });

    // Two quick settings writes start two reads, and the database may answer
    // the first one last. The snapshot decides which hosts the plugin may
    // reach, so a host the second write removed must not come back (#1293).
    describe('when two overlap (#1293)', () => {
      /** One read of the plugin's row, answered when the test says. */
      const pendingRead = () => {
        let resolve: (row: Plugin) => void = () => undefined;
        let reject: (error: Error) => void = () => undefined;
        const promise = new Promise<Plugin>((onResolve, onReject) => {
          resolve = onResolve;
          reject = onReject;
        });

        return { promise, resolve, reject };
      };

      /** Starts two refreshes, and answers the functions that end the first's read and the second's. */
      const startTwo = () => {
        const first = pendingRead();
        const second = pendingRead();
        db.plugin.findUnique.mockReturnValueOnce(first.promise as never).mockReturnValueOnce(second.promise as never);

        return {
          first,
          second,
          refreshes: [service.refresh('acme.demo-sink'), service.refresh('acme.demo-sink')] as const,
        };
      };

      it('keeps what the later one read when the earlier one answers last', async () => {
        const refreshed: string[] = [];
        service.prime('acme.demo-sink', { host: 'https://zero.test' });
        service.onRefreshed((slug) => refreshed.push(slug));
        const { first, second, refreshes } = startTwo();

        second.resolve(makePluginRow({ config: { host: 'https://new.test' } }));
        await refreshes[1];
        first.resolve(makePluginRow({ config: { host: 'https://old.test' } }));
        await refreshes[0];

        expect(service.snapshotFor('acme.demo-sink')).toEqual({ host: 'https://new.test' });
        expect(refreshed).toEqual(['acme.demo-sink']);
      });

      it('keeps the snapshot dropped when the later one found the plugin uninstalled', async () => {
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        service.prime('acme.demo-sink', { host: 'https://old.test' });
        const { first, second, refreshes } = startTwo();

        try {
          second.resolve(makePluginRow({ uninstalledAt: new Date('2026-12-24T00:00:00Z') }));
          await refreshes[1];
          first.resolve(makePluginRow({ config: { host: 'https://old.test' } }));
          await refreshes[0];

          expect(service.snapshotFor('acme.demo-sink')).toEqual({});
        } finally {
          warnSpy.mockRestore();
        }
      });

      it('takes what the earlier one read when the later one fails', async () => {
        const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        service.prime('acme.demo-sink', { host: 'https://old.test' });
        const { first, second, refreshes } = startTwo();

        try {
          second.reject(new Error('db down'));
          await refreshes[1];
          first.resolve(makePluginRow({ config: { host: 'https://new.test' } }));
          await refreshes[0];

          expect(service.snapshotFor('acme.demo-sink')).toEqual({ host: 'https://new.test' });
        } finally {
          errorSpy.mockRestore();
        }
      });
    });
  });

  describe('onModuleInit subscription', () => {
    it('subscribes and refreshes the slug named in each reload event', async () => {
      await service.onModuleInit();

      expect(events.subscribe).toHaveBeenCalledTimes(1);

      service.prime('acme.demo-sink', { apiKey: 'old' });
      db.plugin.findUnique.mockResolvedValue(makePluginRow({ config: { apiKey: 'reloaded' } }));

      const handler = events.subscribe.mock.calls[0]?.[0] as PluginConfigReloadHandler;
      await handler({ slug: 'acme.demo-sink' });

      expect(service.snapshotFor('acme.demo-sink')).toEqual({ apiKey: 'reloaded' });
    });
  });

  describe('refreshOnInterval', () => {
    it('re-reads every known slug', async () => {
      service.prime('plugin-a', {});
      service.prime('plugin-b', {});
      db.plugin.findUnique.mockResolvedValue(makePluginRow({ config: { fresh: true } }));

      await service.refreshOnInterval();

      expect(db.plugin.findUnique).toHaveBeenCalledTimes(2);
      expect(service.snapshotFor('plugin-a')).toEqual({ fresh: true });
      expect(service.snapshotFor('plugin-b')).toEqual({ fresh: true });
    });

    it('does nothing when no slug is known', async () => {
      await service.refreshOnInterval();

      expect(db.plugin.findUnique).not.toHaveBeenCalled();
    });
  });

  // A plugin in a separate process reads `config.current()` from a copy the
  // server pushes, so whoever pushes it must hear of each refresh (#197).
  describe('onRefreshed (#197)', () => {
    let refreshed: string[];

    beforeEach(() => {
      refreshed = [];
      service.onRefreshed((slug) => refreshed.push(slug));
    });

    it('tells its listeners once a refresh has swapped the snapshot, which they then read', async () => {
      const seen: unknown[] = [];
      service.onRefreshed((slug) => seen.push(service.snapshotFor(slug)));
      service.prime('acme.demo-sink', { apiKey: 'old' });
      db.plugin.findUnique.mockResolvedValue(makePluginRow({ config: { apiKey: 'new' } }));

      await service.refresh('acme.demo-sink');

      expect(refreshed).toEqual(['acme.demo-sink']);
      expect(seen).toEqual([{ apiKey: 'new' }]);
    });

    it.each([
      ['is gone', null],
      ['is uninstalled', makePluginRow({ uninstalledAt: new Date('2026-12-08T00:00:00Z') })],
    ])('tells them once a refresh has dropped the snapshot of a plugin that %s', async (_what, row) => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      service.prime('acme.demo-sink', { apiKey: 'old' });
      db.plugin.findUnique.mockResolvedValue(row);

      try {
        await service.refresh('acme.demo-sink');

        expect(refreshed).toEqual(['acme.demo-sink']);
        expect(service.snapshotFor('acme.demo-sink')).toEqual({});
      } finally {
        warnSpy.mockRestore();
      }
    });

    // The interval re-reads every plugin's row, and most find it as it was:
    // a plugin in a separate process is sent its snapshot only when it
    // changed (#197).
    it('tells them nothing when the refresh reads the settings the snapshot holds', async () => {
      service.prime('acme.demo-sink', { apiKey: 'same', nested: { depth: 1 } });
      db.plugin.findUnique.mockResolvedValue(makePluginRow({ config: { apiKey: 'same', nested: { depth: 1 } } }));

      await service.refresh('acme.demo-sink');

      expect(refreshed).toEqual([]);
      expect(service.snapshotFor('acme.demo-sink')).toEqual({ apiKey: 'same', nested: { depth: 1 } });
    });

    it('tells them nothing when the refresh drops a snapshot nothing held', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      db.plugin.findUnique.mockResolvedValue(null);

      try {
        await service.refresh('acme.demo-sink');

        expect(refreshed).toEqual([]);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('tells them nothing when the refresh fails and the snapshot stays', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      service.prime('acme.demo-sink', { apiKey: 'old' });
      db.plugin.findUnique.mockRejectedValue(new Error('db down'));

      try {
        await service.refresh('acme.demo-sink');

        expect(refreshed).toEqual([]);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('tells them nothing of a load: priming and evicting are not refreshes', () => {
      service.prime('acme.demo-sink', { apiKey: 'k' });
      service.evict('acme.demo-sink');

      expect(refreshed).toEqual([]);
    });

    it('stops telling a listener that has left, and keeps telling the others', async () => {
      const left: string[] = [];
      const leave = service.onRefreshed((slug) => left.push(slug));
      // Each refresh reads changed settings, so each has something to tell.
      db.plugin.findUnique
        .mockResolvedValueOnce(makePluginRow({ config: { apiKey: 'first' } }))
        .mockResolvedValueOnce(makePluginRow({ config: { apiKey: 'second' } }));

      await service.refresh('acme.demo-sink');
      leave();
      leave();
      await service.refresh('acme.demo-sink');

      expect(left).toEqual(['acme.demo-sink']);
      expect(refreshed).toEqual(['acme.demo-sink', 'acme.demo-sink']);
    });

    it('a listener that throws breaks neither the refresh nor the listeners after it', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const after: string[] = [];
      service.onRefreshed(() => {
        throw new Error('the listener failed');
      });
      service.onRefreshed((slug) => after.push(slug));
      service.prime('acme.demo-sink', { apiKey: 'old' });
      db.plugin.findUnique.mockResolvedValue(makePluginRow({ config: { apiKey: 'new' } }));

      try {
        await service.refresh('acme.demo-sink');

        expect(service.snapshotFor('acme.demo-sink')).toEqual({ apiKey: 'new' });
        expect(after).toEqual(['acme.demo-sink']);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('the listener failed'),
          expect.stringContaining('Error: the listener failed'),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });
  });
});
