import type { Logger } from '@nestjs/common';
import type { PrismaClient } from '../client';

/**
 * The stores the server ships (#933). A key is fixed and never changes: it is
 * how a later sync finds the store whatever an admin renamed it.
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
 * values, a store never gets an update here: an admin's rename, address
 * change or retirement of a seeded store must survive a restart (#933).
 * `skipDuplicates` also skips a store the `lower(name)` index refuses because
 * an admin already took the name for a store of their own; that one stays
 * absent, and the log names it.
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
  const skipped = SEEDED_STORES.filter(({ key }) => !present.has(key)).map(({ key }) => key);

  logger.log(`Seeded ${count} new stores, kept the ${present.size - count} already there`);

  if (skipped.length > 0) {
    logger.warn(`Skipped seeded stores whose name another store already holds: ${skipped.join(', ')}`);
  }
}
