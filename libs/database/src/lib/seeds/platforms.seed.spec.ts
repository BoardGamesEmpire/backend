import type { Logger } from '@nestjs/common';
import type { PrismaClient } from '../client';
import { PlatformType } from '../client';
import { platformsSeed } from './platforms.seed';

describe('platformsSeed', () => {
  const upsert = jest.fn().mockResolvedValue({ id: 'platform-1', name: 'Platform' });
  const client = { platform: { upsert } } as unknown as PrismaClient;
  const logger = { log: jest.fn() } as unknown as Logger;

  beforeEach(() => upsert.mockClear());

  it('ships the tabletop and the virtual tabletops as system platforms (#1569)', async () => {
    await platformsSeed(client, logger);

    expect(upsert.mock.calls.map(([{ create }]) => [create.slug, create.name, create.platformType])).toEqual([
      ['tabletop', 'Tabletop', PlatformType.Tabletop],
      ['board-game-arena', 'Board Game Arena', PlatformType.VirtualTabletop],
      ['tabletopia', 'Tabletopia', PlatformType.VirtualTabletop],
      ['tabletop-simulator', 'Tabletop Simulator', PlatformType.VirtualTabletop],
      ['roll20', 'Roll20', PlatformType.VirtualTabletop],
      ['foundry-vtt', 'Foundry VTT', PlatformType.VirtualTabletop],
    ]);
  });

  // A second run writes what is already there. A platform an import created
  // under a seeded slug is taken over: it gets the shipped name and type.
  it('upserts each by slug, updating it to what it would create (#1569)', async () => {
    await platformsSeed(client, logger);

    for (const [{ where, create, update }] of upsert.mock.calls) {
      const { slug, ...rest } = create;
      expect(where).toEqual({ slug });
      expect(update).toEqual(rest);
      expect(rest.isSystem).toBe(true);
    }
  });
});
