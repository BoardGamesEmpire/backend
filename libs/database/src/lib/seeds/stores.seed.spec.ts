import type { Logger } from '@nestjs/common';
import type { PrismaClient } from '../client';
import { SEEDED_STORES, storesSeed } from './stores.seed';

function fakeLogger() {
  const lines: string[] = [];
  const push = (message: unknown) => void lines.push(String(message));
  return { lines, logger: { log: push, warn: push, error: push, debug: push, verbose: push } as unknown as Logger };
}

function fakeClient(options: { created?: number; present?: readonly string[] } = {}) {
  const createMany = jest.fn().mockResolvedValue({ count: options.created ?? SEEDED_STORES.length });
  const findMany = jest
    .fn()
    .mockResolvedValue((options.present ?? SEEDED_STORES.map((store) => store.key)).map((key) => ({ key })));
  const update = jest.fn();
  const updateMany = jest.fn();
  const upsert = jest.fn();
  const client = { store: { createMany, findMany, update, updateMany, upsert } } as unknown as PrismaClient;

  return { client, createMany, findMany, update, updateMany, upsert };
}

describe('storesSeed', () => {
  it('ships the nine stores, each with a distinct key and an https site (#933)', () => {
    expect(SEEDED_STORES.map(({ key, name }) => [key, name])).toEqual([
      ['steam', 'Steam'],
      ['gog', 'GOG'],
      ['epic-games-store', 'Epic Games Store'],
      ['playstation-store', 'PlayStation Store'],
      ['xbox-store', 'Xbox Store'],
      ['nintendo-eshop', 'Nintendo eShop'],
      ['itch-io', 'itch.io'],
      ['app-store', 'App Store'],
      ['google-play', 'Google Play'],
    ]);
    expect(new Set(SEEDED_STORES.map((store) => store.key)).size).toBe(9);
    for (const store of SEEDED_STORES) {
      expect(new URL(store.siteUrl).protocol).toBe('https:');
      expect(store.siteUrl).not.toContain('?');
    }
  });

  it('creates each seeded store by key and never overwrites one (#933)', async () => {
    const { client, createMany, update, updateMany, upsert } = fakeClient();

    await storesSeed(client, fakeLogger().logger);

    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany).toHaveBeenCalledWith({ data: SEEDED_STORES, skipDuplicates: true });
    expect(update).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('names a seeded store skipped because an admin already took its name (#933)', async () => {
    const present = SEEDED_STORES.map((store) => store.key).filter((key) => key !== 'steam');
    const { client, findMany } = fakeClient({ created: 0, present });
    const { logger, lines } = fakeLogger();

    await storesSeed(client, logger);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(lines.join('\n')).toMatch(/skipped.*steam/i);
    expect(lines.join('\n')).not.toMatch(/skipped.*gog/i);
  });

  it('reads nothing back when every store was created (#933)', async () => {
    const { client, findMany } = fakeClient();

    await storesSeed(client, fakeLogger().logger);

    expect(findMany).not.toHaveBeenCalled();
  });
});
