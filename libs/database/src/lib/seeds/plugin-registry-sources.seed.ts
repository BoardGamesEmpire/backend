import type { Logger } from '@nestjs/common';
import type { PrismaClient } from '../client';
import { OFFICIAL_REGISTRY_SOURCE } from '../utils/plugin-registry.constants';

/**
 * Seeds the official plugin registry source (#1097). Unlike the settings
 * seeds, this one overwrites: the name, index URL and `official` flag are
 * fixed in code, so a release can move the index and a hand edit of the row
 * does not outlast a restart. The fetch bookkeeping (`lastFetchedAt`,
 * `lastFetchError`, `registrySchemaVersion`) is never written here: the seed
 * fetches nothing, and a restart must not erase what the last fetch recorded.
 *
 * A trigger keeps the row from being deleted, so the upsert always finds it or
 * creates it on a fresh install.
 */
export async function pluginRegistrySourcesSeed(prisma: PrismaClient, logger: Logger) {
  logger.debug('Seeding the official plugin registry...');

  const fields = {
    indexUrl: OFFICIAL_REGISTRY_SOURCE.indexUrl,
    name: OFFICIAL_REGISTRY_SOURCE.name,
    official: true,
  };

  await prisma.pluginRegistrySource.upsert({
    where: { slug: OFFICIAL_REGISTRY_SOURCE.slug },
    update: fields,
    create: { ...fields, slug: OFFICIAL_REGISTRY_SOURCE.slug },
  });
}
