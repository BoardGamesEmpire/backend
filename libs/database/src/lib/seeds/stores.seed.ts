import type { Logger } from '@nestjs/common';
import type { PrismaClient } from '../client';
import { Prisma } from '../client';

/**
 * The stores the server ships (#933). A key is fixed and never changes: it is
 * how a later sync finds the store whatever a server admin renamed it.
 */
export const SEEDED_STORES: readonly { readonly key: string; readonly name: string; readonly siteUrl: string }[] = [
  { key: 'steam', name: 'Steam', siteUrl: 'https://store.steampowered.com/' },
  { key: 'gog', name: 'GOG', siteUrl: 'https://www.gog.com/' },
  { key: 'epic-games-store', name: 'Epic Games Store', siteUrl: 'https://store.epicgames.com/' },
  { key: 'playstation-store', name: 'PlayStation Store', siteUrl: 'https://store.playstation.com/' },
  { key: 'xbox-store', name: 'Xbox Store', siteUrl: 'https://www.xbox.com/' },
  { key: 'nintendo-eshop', name: 'Nintendo eShop', siteUrl: 'https://www.nintendo.com/' },
  { key: 'itch-io', name: 'itch.io', siteUrl: 'https://itch.io/' },
  { key: 'app-store', name: 'App Store', siteUrl: 'https://www.apple.com/app-store/' },
  { key: 'google-play', name: 'Google Play', siteUrl: 'https://play.google.com/' },
];

/**
 * Seeds the shipped stores, creating only the ones whose key is missing.
 *
 * Unlike the game lengths, which every start writes back to the shipped
 * values, a seeded store already keyed is never touched: a server admin's
 * rename, address change or retirement of it must survive a restart (#933).
 *
 * `skipDuplicates` also skips a store the `lower(name)` index refuses because
 * a server admin already added a store under that name. A sync finds its
 * store by key (#936 looks up `steam`), so the key must exist on every server,
 * and the store a server admin added under that name is that store: the key
 * is given to it, when it has none, and nothing else of it changes. The match
 * is `lower(name)` equality, exactly what the index compares. A retired
 * namesake gets the key too and stays retired: it is that store, and the
 * retirement is the server admin's, which a restart never undoes, as with a
 * seeded store a server admin retired. A name a store with another key holds
 * leaves the key missing, and the log says so.
 */
export async function storesSeed(prisma: PrismaClient, logger: Logger) {
  const { count } = await prisma.store.createMany({ data: [...SEEDED_STORES], skipDuplicates: true });

  if (count === SEEDED_STORES.length) {
    logger.log(`Seeded ${count} stores`);
    return;
  }

  // A store present on an earlier start is expected. A missing key means its
  // name was already taken, so one read names those.
  const present = new Set(
    (
      await prisma.store.findMany({
        where: { key: { in: SEEDED_STORES.map(({ key }) => key) } },
        select: { key: true },
      })
    ).map(({ key }) => key),
  );
  const missing = SEEDED_STORES.filter(({ key }) => !present.has(key));

  logger.log(`Seeded ${count} new stores, kept the ${present.size - count} already there`);

  // Stamped with the app's clock, as Prisma's `@updatedAt` is: the raw write
  // skips it (#933).
  const updatedAt = new Date();
  const given: string[] = [];
  const leftOut: string[] = [];
  for (const { key, name } of missing) {
    // Raw SQL so the match is the index's own lower(name) equality, not the
    // ILIKE Prisma's case-insensitive mode sends (#933).
    const changed = await prisma.$executeRaw(
      Prisma.sql`UPDATE stores SET key = ${key}, updated_at = ${updatedAt} WHERE key IS NULL AND lower(name) = lower(${name})`,
    );
    (changed > 0 ? given : leftOut).push(key);
  }

  if (given.length > 0) {
    logger.log(`Gave seeded keys to the stores a server admin added under their names: ${given.join(', ')}`);
  }

  if (leftOut.length === 0) {
    return;
  }

  // Another server process booting at the same time may have given the key
  // first; only a key still missing is worth a warning.
  const nowPresent = new Set(
    (await prisma.store.findMany({ where: { key: { in: leftOut } }, select: { key: true } })).map(({ key }) => key),
  );
  const stillMissing = leftOut.filter((key) => !nowPresent.has(key));

  if (stillMissing.length > 0) {
    logger.warn(`Left out seeded stores whose name a store with another key holds: ${stillMissing.join(', ')}`);
  }
}
