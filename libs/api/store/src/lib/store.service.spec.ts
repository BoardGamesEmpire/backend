import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import { plainToInstance } from 'class-transformer';
import { ListStoresQueryDto } from './dto/list-stores.query.dto';
import { StoreService } from './store.service';

const NOW = new Date('2026-12-05T12:00:00.000Z');

// The mock database ignores `select` and answers whole rows, so a row has every column.
const row = (id: string, name: string, retiredAt: Date | null = null) => ({
  createdAt: NOW,
  id,
  key: null,
  name,
  retiredAt,
  siteUrl: `https://${id}.example/`,
  updatedAt: NOW,
});

describe('StoreService', () => {
  let service: StoreService;
  let db: MockDatabaseService;

  beforeEach(async () => {
    const testing = await createTestingModuleWithDb({ providers: [StoreService] });

    db = testing.db;
    service = testing.module.get(StoreService);
    db.store.findMany.mockResolvedValue([]);
  });

  describe('list', () => {
    const whereOf = () => db.store.findMany.mock.calls[0][0]?.where;

    it('leaves retired stores out unless includeRetired (#933)', async () => {
      await service.list(new ListStoresQueryDto());
      expect(whereOf()).toEqual({ retiredAt: null });

      db.store.findMany.mockClear();
      await service.list(plainToInstance(ListStoresQueryDto, { includeRetired: 'false' }));
      expect(whereOf()).toEqual({ retiredAt: null });

      db.store.findMany.mockClear();
      await service.list(plainToInstance(ListStoresQueryDto, { includeRetired: 'true' }));
      expect(whereOf()).toEqual({});
    });

    it('never reads the internal key, so it cannot reach the wire (#933)', async () => {
      await service.list(new ListStoresQueryDto());

      expect(db.store.findMany.mock.calls[0][0]?.select).toEqual({
        id: true,
        name: true,
        retiredAt: true,
        siteUrl: true,
      });
    });

    it('orders by name ignoring case, then by id (#933)', async () => {
      db.store.findMany.mockResolvedValue([
        row('b', 'itch.io'),
        row('d', 'steam'),
        row('a', 'GOG'),
        row('c', 'Epic Games Store'),
        row('f', 'Same'),
        row('e', 'same'),
      ]);

      const stores = await service.list(new ListStoresQueryDto());

      expect(stores.map(({ id }) => id)).toEqual(['c', 'a', 'b', 'e', 'f', 'd']);
    });

    it('answers a retired store with the time it was retired (#933)', async () => {
      db.store.findMany.mockResolvedValue([row('a', 'Old Store', NOW)]);

      const stores = await service.list(plainToInstance(ListStoresQueryDto, { includeRetired: 'true' }));

      expect(stores).toEqual([expect.objectContaining({ id: 'a', name: 'Old Store', retiredAt: NOW })]);
    });
  });
});
