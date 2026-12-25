import { QuotaScope } from '@bge/database';
import { ApiProperty } from '@nestjs/swagger';
import type { QuotaResource } from '../constants/quota-resource';
import { QUOTA_RESOURCES } from '../constants/quota-resource';

/**
 * Wire shape of a quota row. `scopeId` is `null` for a type-level default
 * (the storage sentinel is never surfaced); `limit` is a decimal string.
 */
export interface QuotaView {
  readonly createdById: string | null;
  readonly description: string | null;
  readonly enforced: boolean;
  readonly householdId: string | null;
  readonly id: string;
  readonly limit: string;
  readonly resource: QuotaResource;
  readonly scope: QuotaScope;
  readonly scopeId: string | null;
  readonly softOverage: boolean;
  readonly updatedById: string | null;
}

/**
 * OpenAPI model for one row of a quota list. `implements QuotaView` keeps it
 * honest: a field added to the view and left out here fails to compile rather
 * than ships undocumented (#374).
 */
export class QuotaResponseDto implements QuotaView {
  @ApiProperty({ description: 'Quota identifier' })
  id!: string;

  @ApiProperty({ enum: QuotaScope, enumName: 'QuotaScope', description: 'What the quota applies to' })
  scope!: QuotaScope;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The household, membership or user the quota applies to. Null for a server quota, and for a default quota, ' +
      'which applies to every target at its scope that has no quota of its own.',
  })
  scopeId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The household the quota belongs to, or null when it belongs to none',
  })
  householdId!: string | null;

  @ApiProperty({ enum: QUOTA_RESOURCES, description: 'The quota resource: what is limited' })
  resource!: QuotaResource;

  @ApiProperty({
    description: 'The limit, a whole number as a decimal string because it can be past what a JSON number holds',
    example: '5368709120',
  })
  limit!: string;

  @ApiProperty({ description: 'Whether going over the limit warns rather than blocks' })
  softOverage!: boolean;

  @ApiProperty({ description: 'False when the quota is switched off, which means no limit at its scope' })
  enforced!: boolean;

  @ApiProperty({ type: String, nullable: true, description: 'Why the quota exists, as whoever set it noted' })
  description!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'The user who created the quota' })
  createdById!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'The user who last changed the quota' })
  updatedById!: string | null;
}
