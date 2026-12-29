import type { Platform } from '@bge/database';
import { PlatformType } from '@bge/database';
import { ApiProperty } from '@nestjs/swagger';

/** The platform a collection row's game or product is on (#1070, #1573). */
export class CollectionPlatformSummaryDto implements Pick<Platform, 'id' | 'name' | 'platformType' | 'slug'> {
  @ApiProperty({ description: 'Unique platform identifier' })
  id!: string;

  @ApiProperty({ description: 'Platform name' })
  name!: string;

  @ApiProperty({ description: 'Platform slug' })
  slug!: string;

  @ApiProperty({ enum: PlatformType, enumName: 'PlatformType', description: 'Kind of platform' })
  platformType!: PlatformType;
}
