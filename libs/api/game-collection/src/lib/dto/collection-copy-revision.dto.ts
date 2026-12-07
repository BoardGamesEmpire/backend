import { ApiProperty, PickType } from '@nestjs/swagger';
import type { CopyRevisionValues } from '../collection-revisions';
import { restoredCopyOf } from '../collection-revisions';
import { formatPartialDate } from '../values/partial-date';
import type { CollectionReleaseSummaryDto, CollectionStoreSummaryDto } from './collection-copy.dto';
import { CollectionCopyDto } from './collection-copy.dto';

/**
 * What a copy said before a correction, in the shape the entry's owner reads the copy
 * (#1231): dates at their precision, prices as one value, the edition's
 * name and year, and the store's id and name (#933). When the user last
 * edited the copy, the upstream account that synced it, and the client request
 * id its add carried (#1613) are no part of it.
 */
export class CollectionCopyRevisionValuesDto extends PickType(CollectionCopyDto, [
  'acquiredFrom',
  'acquiredOn',
  'condition',
  'currentValue',
  'note',
  'pricePaid',
  'release',
  'removedAt',
  'removedOn',
  'removeReason',
  'store',
] as const) {}

/** A revision of a copy: what it said before the entry's owner corrected it (#1231). */
export class CollectionCopyRevisionDto {
  @ApiProperty({
    type: String,
    format: 'date-time',
    description: 'When the correction that kept this revision was made',
  })
  createdAt!: Date;

  @ApiProperty({ description: 'Unique revision identifier' })
  id!: string;

  @ApiProperty({
    type: CollectionCopyRevisionValuesDto,
    description:
      'What the copy said before the correction. An edition deleted since reads as none, and restoring the ' +
      'revision gives the copy none. A store retired since is still shown, and restoring the revision gives ' +
      'the copy that store back; one no longer there reads as none, and restoring the revision gives the copy none.',
  })
  values!: CollectionCopyRevisionValuesDto;
}

/**
 * A revision in the entry owner's shape (#1231). `release` is the edition its
 * values name, as it is now, or null when they name none or it has been
 * deleted since. `store` is the store they name, as it is now, retired since
 * or not, or null when they name none (#933).
 */
export function toCollectionCopyRevisionDto(
  revision: { createdAt: Date; id: string },
  values: CopyRevisionValues,
  release: CollectionReleaseSummaryDto | null,
  store: CollectionStoreSummaryDto | null,
): CollectionCopyRevisionDto {
  const { description, removal } = restoredCopyOf(values);

  return {
    createdAt: revision.createdAt,
    id: revision.id,
    values: {
      ...description,
      release,
      removedAt: removal.removedAt,
      removedOn: removal.removedOn === null ? null : formatPartialDate(removal.removedOn),
      removeReason: removal.removeReason,
      store,
    },
  };
}

export class CollectionCopyRevisionListResponseDto {
  @ApiProperty({ type: [CollectionCopyRevisionDto], description: "The copy's revisions, newest first" })
  revisions!: CollectionCopyRevisionDto[];
}
