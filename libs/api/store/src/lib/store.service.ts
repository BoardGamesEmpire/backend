import type { Prisma } from '@bge/database';
import { DatabaseService } from '@bge/database';
import { Injectable } from '@nestjs/common';
import type { ListStoresQueryDto } from './dto/list-stores.query.dto';
import type { StoreDto } from './dto/store.dto';

/** What a reader sees of a store: no `key`, which stays inside the server (#933). */
export const STORE_SELECT = {
  id: true,
  name: true,
  retiredAt: true,
  siteUrl: true,
} as const satisfies Prisma.StoreSelect;

// `accent` sensitivity ignores case only: "Café" and "Cafe" are different
// names to the unique index, so they stay different here.
const BY_NAME = new Intl.Collator('en', { sensitivity: 'accent' });

@Injectable()
export class StoreService {
  constructor(private readonly db: DatabaseService) {}

  /**
   * The stores, A to Z by name ignoring case, and by id between two names
   * that compare equal, so the list reads the same every time (#933). The sort
   * runs here, not in the query: Prisma can't order by `lower(name)`, and the
   * list is a handful of admin-curated rows, so it isn't paged.
   *
   * Retired stores are left out unless `includeRetired` asks for them.
   */
  async list({ includeRetired }: ListStoresQueryDto): Promise<StoreDto[]> {
    const stores = await this.db.store.findMany({
      where: includeRetired ? {} : { retiredAt: null },
      select: STORE_SELECT,
    });

    return stores.sort((a, b) => BY_NAME.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
}
