import type { ProductSummary } from '@bge/database';
import { GameCondition, GameRemovalReason } from '@bge/database';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { OwnerCopyRow } from '../collection-row';
import type { Money } from '../values/money';
import { moneyFromColumns } from '../values/money';
import { formatPartialDate, partialDateFromColumns } from '../values/partial-date';
import { CollectionProductVersionDto, toCollectionProductVersionDto } from './collection-product.dto';
import { MoneyDto } from './money.dto';

/** A copy's edition: the release's name and year (#1231). */
export class CollectionReleaseSummaryDto {
  @ApiProperty({ description: 'Unique release identifier' })
  id!: string;

  @ApiPropertyOptional({ description: 'Edition name (e.g. "5th Edition Deluxe")', nullable: true })
  editionName!: string | null;

  @ApiPropertyOptional({ description: 'Year of this release', nullable: true })
  releaseYear!: number | null;
}

/** The store a digital copy was bought from: its id and name (#933). */
export class CollectionStoreSummaryDto {
  @ApiProperty({ description: 'Unique store identifier' })
  id!: string;

  @ApiProperty({ description: 'Name of the store' })
  name!: string;
}

/**
 * One copy of a game or a product, as the entry's owner reads it (#1231): its
 * edition or product version (#1573), its condition, the store a digital copy was bought from (#933), its acquisition,
 * what it is worth, a note, its removal, whether it was taken back, and the
 * client request id its add carried (#1613). Dates are sent at their own
 * precision, prices as minor units and a currency.
 */
export class CollectionCopyDto {
  @ApiProperty({ description: 'Unique copy identifier' })
  id!: string;

  @ApiProperty({ type: CollectionReleaseSummaryDto, nullable: true, description: "The copy's edition" })
  release!: CollectionReleaseSummaryDto | null;

  @ApiProperty({
    type: CollectionProductVersionDto,
    nullable: true,
    description:
      'The version of the product this copy is, also once the product or version is deleted or made private. Null ' +
      'for a copy of a game, and when the copy names no version.',
  })
  productVersion!: CollectionProductVersionDto | null;

  @ApiProperty({ enum: GameCondition, nullable: true, description: 'The condition of a physical copy' })
  condition!: GameCondition | null;

  @ApiProperty({
    type: CollectionStoreSummaryDto,
    nullable: true,
    description: 'Where a digital copy was bought. A store retired since is still shown.',
  })
  store!: CollectionStoreSummaryDto | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'When the copy was acquired, as exactly as known: a year (`2019`), a month (`2019-03`) or a day ' +
      '(`2019-03-02`). Null when unknown.',
    example: '2019-03',
  })
  acquiredOn!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Where the copy came from, in your own words' })
  acquiredFrom!: string | null;

  @ApiProperty({ type: MoneyDto, nullable: true, description: 'What was paid for the copy' })
  pricePaid!: Money | null;

  @ApiProperty({ type: MoneyDto, nullable: true, description: 'What the copy is worth now, as you value it' })
  currentValue!: Money | null;

  @ApiProperty({ type: String, nullable: true, description: 'A note about the copy, kept as written, in Markdown' })
  note!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the removal was recorded. Null while you still own the copy.',
  })
  removedAt!: Date | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'When the copy left your collection, as exactly as known: a year, a month or a day',
    example: '2024-06',
  })
  removedOn!: string | null;

  @ApiProperty({ enum: GameRemovalReason, nullable: true, description: 'Why the copy left your collection' })
  removeReason!: GameRemovalReason | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'When you took the copy back, saying you never had it: it counts as neither owned nor removed. Null ' +
      'unless taken back. Only the copies list shows a copy taken back.',
  })
  retractedAt!: Date | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The client request id you sent with the add that made this copy. Null when it was added without one.',
  })
  clientRequestId!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

/**
 * The entry owner's shape of a copy row: each date at its precision, each price
 * as one value (#1231). `version` is what the owner sees of the product version
 * the copy names (`readOwnVersions`), required so that no caller forgets to
 * read it (#1573).
 */
export function toCollectionCopyDto(row: OwnerCopyRow, version: ProductSummary | null): CollectionCopyDto {
  const acquired = partialDateFromColumns(row.acquiredOn, row.acquiredOnPrecision);
  const removed = partialDateFromColumns(row.removedOn, row.removedOnPrecision);

  return {
    id: row.id,
    release: row.release,
    productVersion: toCollectionProductVersionDto(version),
    condition: row.condition,
    store: row.store,
    acquiredOn: acquired === null ? null : formatPartialDate(acquired),
    acquiredFrom: row.acquiredFrom,
    pricePaid: moneyFromColumns(row.pricePaidAmount, row.pricePaidCurrency),
    currentValue: moneyFromColumns(row.currentValueAmount, row.currentValueCurrency),
    note: row.note,
    removedAt: row.removedAt,
    removedOn: removed === null ? null : formatPartialDate(removed),
    removeReason: row.removeReason,
    retractedAt: row.retractedAt,
    clientRequestId: row.clientRequestId,
    createdAt: row.createdAt,
  };
}

export class CollectionCopyListResponseDto {
  @ApiProperty({ type: [CollectionCopyDto], description: 'Every copy the entry holds, oldest first' })
  copies!: CollectionCopyDto[];
}

export class CollectionCopyMessageResponseDto {
  @ApiProperty({ type: CollectionCopyDto })
  copy!: CollectionCopyDto;

  @ApiProperty({ example: 'Copy added successfully' })
  message!: string;
}
