import type { ProductSummary } from '@bge/database';
import { GameType, ProductKind } from '@bge/database';
import { ApiProperty } from '@nestjs/swagger';
import { CollectionPlatformSummaryDto } from './collection-platform.dto';

/** What a collection entry is for: a game, on one platform, or a product (#1573). */
export const CollectionEntryEntity = { Game: 'game', Product: 'product' } as const;

export type CollectionEntryEntity = (typeof CollectionEntryEntity)[keyof typeof CollectionEntryEntity];

/** The product a collection row embeds: what a list shows, filters and sorts on (#1573). */
export class CollectionProductDto implements Omit<ProductSummary, 'format' | 'parentId'> {
  @ApiProperty({ description: 'Unique product identifier' })
  id!: string;

  @ApiProperty({ description: 'Title of the product' })
  title!: string;

  @ApiProperty({ type: String, nullable: true, description: 'Subtitle of the product. Null when it has none.' })
  subtitle!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Full image URL. Null when it has none.' })
  image!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Thumbnail image URL. Null when it has none.' })
  thumbnail!: string | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Year the product was published. Null when unknown.' })
  publishYear!: number | null;

  @ApiProperty({
    enum: ProductKind,
    enumName: 'ProductKind',
    description: 'What shape the product is, such as a book or an accessory',
  })
  kind!: ProductKind;

  @ApiProperty({
    enum: GameType,
    enumName: 'GameType',
    nullable: true,
    description: 'What kind of game the product is for, such as a board game. Null when it isn’t classified.',
  })
  gameType!: GameType | null;

  @ApiProperty({
    type: CollectionPlatformSummaryDto,
    nullable: true,
    description: 'The platform the product is played on. Null when it is on none.',
  })
  platform!: CollectionPlatformSummaryDto | null;
}

/** The version of a product a copy is: one printing or format of it (#1573). */
export class CollectionProductVersionDto implements Pick<ProductSummary, 'format' | 'id' | 'publishYear' | 'title'> {
  @ApiProperty({ description: 'Unique product version identifier' })
  id!: string;

  @ApiProperty({ description: 'Title of the version' })
  title!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The version’s format, such as PDF or hardcover. Null when unknown.',
  })
  format!: string | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Year the version was published. Null when unknown.' })
  publishYear!: number | null;
}

/** A product as a collection row sends it: each field named, so no other ships (#1573). */
export function toCollectionProductDto(product: ProductSummary): CollectionProductDto {
  return {
    id: product.id,
    title: product.title,
    subtitle: product.subtitle,
    image: product.image,
    thumbnail: product.thumbnail,
    publishYear: product.publishYear,
    kind: product.kind,
    gameType: product.gameType,
    platform: product.platform,
  };
}

/** A version as a copy sends it, or null when the copy names none or the reader may not see it (#1573). */
export function toCollectionProductVersionDto(version: ProductSummary | null): CollectionProductVersionDto | null {
  return version && { id: version.id, title: version.title, format: version.format, publishYear: version.publishYear };
}
