import type { Logger } from '@nestjs/common';
import type { Prisma, PrismaClient } from '../client';
import { SEEDED_STORES, storesSeed } from './stores.seed';

function fakeLogger() {
  const lines: string[] = [];
  const push = (message: unknown) => void lines.push(String(message));
  return { lines, logger: { log: push, warn: push, error: push, debug: push, verbose: push } as unknown as Logger };
}

/**
 * A fake client. `present` is the seeded keys a store holds after the insert;
 * `named` is the seeded names a keyless store holds, which the key hand-over
 * finds (its `$executeRaw` answers 1 for those, 0 otherwise).
 */
function fakeClient(options: { created?: number; named?: readonly string[]; present?: readonly string[] } = {}) {
  const createMany = jest.fn().mockResolvedValue({ count: options.created ?? SEEDED_STORES.length });
  const findMany = jest
    .fn()
    .mockResolvedValue((options.present ?? SEEDED_STORES.map((store) => store.key)).map((key) => ({ key })));
  const named = new Set(options.named ?? []);
  const executeRaw = jest.fn(async (query: Prisma.Sql) =>
    query.values.some((value) => named.has(String(value))) ? 1 : 0,
  );
  const update = jest.fn();
  const updateMany = jest.fn();
  const upsert = jest.fn();
  const client = {
    $executeRaw: executeRaw,
    store: { createMany, findMany, update, updateMany, upsert },
  } as unknown as PrismaClient;

  return { client, createMany, executeRaw, findMany, update, updateMany, upsert };
}

/** A raw statement's SQL, each bound value written `?` and whitespace collapsed. */
const sqlOf = (query: Prisma.Sql) => query.strings.join('?').replace(/\s+/g, ' ').trim();

/** Every seeded key but `except`, as the read after the insert finds them. */
const keysBut = (...except: string[]) => SEEDED_STORES.map(({ key }) => key).filter((key) => !except.includes(key));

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
    const { client, createMany, executeRaw, update, updateMany, upsert } = fakeClient();

    await storesSeed(client, fakeLogger().logger);

    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany).toHaveBeenCalledWith({ data: SEEDED_STORES, skipDuplicates: true });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  // A store already keyed is a server admin's to edit, so a restart leaves it
  // as it is, whatever its name now is (#933).
  it('never touches a store already keyed: a restart with every key present writes nothing more (#933)', async () => {
    const { client, executeRaw, update, updateMany, upsert } = fakeClient({ created: 0 });
    const { logger, lines } = fakeLogger();

    await storesSeed(client, logger);

    expect(executeRaw).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(lines).toEqual(['Seeded 0 new stores, kept the 9 already there']);
  });

  // A sync finds its store by key (#936 looks up `steam`), so the key must
  // exist on every server. The keyless store a server admin added under the
  // seeded name is that store: it gets the key, and nothing else of it changes.
  it('gives a missing key to the keyless store with that name, ignoring case, and to no other (#933)', async () => {
    const { client, executeRaw, update, updateMany, upsert } = fakeClient({
      created: 0,
      present: keysBut('steam'),
      named: ['Steam'],
    });
    const { logger, lines } = fakeLogger();

    await storesSeed(client, logger);

    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [query] = executeRaw.mock.calls[0];
    // No retired_at filter: a retired namesake gets the key and stays retired.
    // updated_at is set because the raw write skips Prisma's @updatedAt (#933).
    expect(sqlOf(query)).toBe('UPDATE stores SET key = ?, updated_at = ? WHERE key IS NULL AND lower(name) = lower(?)');
    expect(query.values).toEqual(['steam', expect.any(Date), 'Steam']);
    expect(update).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/gave .*steam/i);
    expect(lines.join('\n')).not.toMatch(/gog/i);
    expect(lines.join('\n')).not.toMatch(/left out/i);
  });

  // Only possible when a store with another key holds the name (a server
  // admin renamed GOG to "Steam", say): that store is never touched, so the
  // key stays missing, and the seed says so rather than failing the start.
  it('leaves a key missing, and says so, when no keyless store holds its name (#933)', async () => {
    const { client, executeRaw } = fakeClient({ created: 0, present: keysBut('steam') });
    const { logger, lines } = fakeLogger();

    await expect(storesSeed(client, logger)).resolves.toBeUndefined();

    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(lines.join('\n')).toMatch(/left out.*steam/i);
    expect(lines.join('\n')).not.toMatch(/gave/i);
  });

  it('reads nothing back when every store was created (#933)', async () => {
    const { client, findMany } = fakeClient();

    await storesSeed(client, fakeLogger().logger);

    expect(findMany).not.toHaveBeenCalled();
  });
});
