import { ApiProperty } from '@nestjs/swagger';
import type { CollectionStats } from '../collection-stats';

/** How many games and expansions of a user's collection the viewer may see (#1910). */
export class CollectionStatsDto implements CollectionStats {
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Expansions and DLC, each counted once however many platforms or mediums it is owned on',
  })
  expansions!: number;

  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description:
      'Every other game, standalone expansions, mods and accessories included, each counted once however many ' +
      'platforms or mediums it is owned on',
  })
  games!: number;
}

export class CollectionStatsEnvelopeDto {
  @ApiProperty({ type: CollectionStatsDto })
  stats!: CollectionStatsDto;
}
