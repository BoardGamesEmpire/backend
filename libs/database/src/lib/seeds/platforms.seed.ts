import type { Logger } from '@nestjs/common';
import type { PrismaClient } from '../client';
import { PlatformType } from '../client';
import { TABLETOP_PLATFORM_SLUG } from '../utils/tabletop-platform';

/**
 * The platforms the server ships: the tabletop, and the sites and apps that
 * stand in for one (#1569).
 */
export const SEEDED_PLATFORMS = [
  { slug: TABLETOP_PLATFORM_SLUG, name: 'Tabletop', platformType: PlatformType.Tabletop },
  { slug: 'board-game-arena', name: 'Board Game Arena', platformType: PlatformType.VirtualTabletop },
  { slug: 'tabletopia', name: 'Tabletopia', platformType: PlatformType.VirtualTabletop },
  { slug: 'tabletop-simulator', name: 'Tabletop Simulator', platformType: PlatformType.VirtualTabletop },
  { slug: 'roll20', name: 'Roll20', platformType: PlatformType.VirtualTabletop },
  { slug: 'foundry-vtt', name: 'Foundry VTT', platformType: PlatformType.VirtualTabletop },
] as const;

/**
 * Seeds system-owned Platform records.
 *
 * A platform an import already created under a seeded slug is that platform,
 * so the seed takes it over on purpose: its name, platform type and
 * `isSystem` become the shipped ones, whatever its DataGateway sent. Its
 * DataGateway links and platform games stay (#1569).
 */
export async function platformsSeed(prisma: PrismaClient, logger: Logger) {
  for (const { slug, name, platformType } of SEEDED_PLATFORMS) {
    const platform = await prisma.platform.upsert({
      where: { slug },
      create: { name, slug, platformType, isSystem: true },
      update: { name, platformType, isSystem: true },
    });

    logger.log(`Seeded system platform: ${platform.name} (id=${platform.id})`);
  }
}
