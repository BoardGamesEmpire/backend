import { ContentType, GameType, PlatformType, ProductKind, WishlistPriority } from '@bge/database';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { ListEntryProduct, ListEntryProductVersion, ListEntryRow, ListEntryView } from '../list-entry-row';
import { ListEntryEntity } from '../list-entry-row';

type EntryGame = NonNullable<ListEntryRow['game']>;
type EntryPlatformGame = NonNullable<ListEntryRow['platformGame']>;
type EntryPlatform = EntryPlatformGame['platform'];
type EntryRelease = NonNullable<ListEntryRow['release']>;

/**
 * The game an entry shows. Each class here implements the row's type, and the
 * service returns these DTOs, so a field on one side only fails the typecheck
 * (#1241).
 */
export class ListEntryGameDto implements EntryGame {
  @ApiProperty({ description: 'Unique game identifier' })
  id!: string;

  @ApiProperty({ description: 'Title of the game' })
  title!: string;

  @ApiPropertyOptional({ description: 'Subtitle of the game', nullable: true })
  subtitle!: string | null;

  @ApiPropertyOptional({ description: 'Full image URL', nullable: true })
  image!: string | null;

  @ApiPropertyOptional({ description: 'Thumbnail image URL', nullable: true })
  thumbnail!: string | null;

  @ApiProperty({
    enum: ContentType,
    enumName: 'ContentType',
    description: 'Content classification (base game, expansion, etc.)',
  })
  contentType!: ContentType;

  @ApiProperty({
    enum: GameType,
    enumName: 'GameType',
    nullable: true,
    description: 'What the game is, such as a board game or a video game. Null when it isn’t classified.',
  })
  gameType!: GameType | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Year the game was published' })
  publishYear!: number | null;
}

export class ListEntryPlatformDto implements EntryPlatform {
  @ApiProperty({ description: 'Unique platform identifier' })
  id!: string;

  @ApiProperty({ description: 'Platform name' })
  name!: string;

  @ApiProperty({ description: 'Platform slug' })
  slug!: string;

  @ApiProperty({ enum: PlatformType, enumName: 'PlatformType', description: 'Kind of platform' })
  platformType!: PlatformType;
}

export class ListEntryPlatformGameDto implements EntryPlatformGame {
  @ApiProperty({ description: 'Unique platform-game identifier' })
  id!: string;

  @ApiPropertyOptional({ description: 'Platform-specific image override', nullable: true })
  image!: string | null;

  @ApiPropertyOptional({ description: 'Platform-specific thumbnail override', nullable: true })
  thumbnail!: string | null;

  @ApiProperty({
    enum: ContentType,
    enumName: 'ContentType',
    nullable: true,
    description:
      'This platform game’s own content type, which overrides the game’s on this platform. Null when it has none, ' +
      'and the game’s applies (#1391).',
  })
  contentType!: ContentType | null;

  @ApiProperty({ type: ListEntryPlatformDto })
  platform!: ListEntryPlatformDto;

  @ApiProperty({ type: ListEntryGameDto })
  game!: ListEntryGameDto;
}

export class ListEntryReleaseDto implements EntryRelease {
  @ApiProperty({ description: 'Unique release identifier' })
  id!: string;

  @ApiPropertyOptional({ description: 'Edition name (e.g. "5th Edition Deluxe")', nullable: true })
  editionName!: string | null;

  @ApiPropertyOptional({ type: Number, description: 'Year of this release', nullable: true })
  releaseYear!: number | null;
}

/** The product an entry shows (#1573). */
export class ListEntryProductDto implements ListEntryProduct {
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
    type: ListEntryPlatformDto,
    nullable: true,
    description: 'The platform the product is played on. Null when it is on none.',
  })
  platform!: ListEntryPlatformDto | null;
}

/** The version of a product an entry names: one printing or format of it (#1573). */
export class ListEntryProductVersionDto implements ListEntryProductVersion {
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

/**
 * A list entry as the routes send it. It names a game on any platform, one
 * platform game or a product, so at most one of `game`, `platformGame` and
 * `product` is set, and none when its product is hidden from the reader
 * (#1241, #1573).
 */
export class ListEntryDto implements ListEntryView {
  @ApiProperty({ description: 'Unique list entry identifier' })
  id!: string;

  @ApiProperty({ description: 'ID of the list the entry is on' })
  listId!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The game, on any platform; null when a platform game or a product',
  })
  gameId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The platform game; null when a game on any platform or a product',
  })
  platformGameId!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'A release of the platform game' })
  releaseId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The product; null when a game or a platform game, and when the reader may not see the product',
  })
  productId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The version of the product; null when the entry names none, and when the reader may not see it',
  })
  productVersionId!: string | null;

  @ApiProperty({
    enum: Object.values(ListEntryEntity),
    enumName: 'ListEntryEntity',
    description: 'What the entry is for. Said even when the reader may not see the product it names.',
  })
  entity!: ListEntryEntity;

  @ApiProperty({
    description:
      "The entry's place on its list, in the order the list's owner chose. Order by it, then by `id`; never index " +
      'by it: a removed entry leaves a gap until the next reorder.',
  })
  position!: number;

  @ApiProperty({
    enum: WishlistPriority,
    enumName: 'WishlistPriority',
    nullable: true,
    description: 'How much the user wants the game or product. Only ever set on a wishlist’s entries.',
  })
  priority!: WishlistPriority | null;

  @ApiProperty({ type: String, nullable: true, description: 'Note, in Markdown, stored as written' })
  note!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;

  @ApiProperty({ type: ListEntryGameDto, nullable: true, description: 'Set when the entry names a game' })
  game!: ListEntryGameDto | null;

  @ApiProperty({
    type: ListEntryPlatformGameDto,
    nullable: true,
    description: 'Set when the entry names a platform game',
  })
  platformGame!: ListEntryPlatformGameDto | null;

  @ApiProperty({ type: ListEntryReleaseDto, nullable: true })
  release!: ListEntryReleaseDto | null;

  @ApiProperty({
    type: ListEntryProductDto,
    nullable: true,
    description: 'Set when the entry names a product the reader may see',
  })
  product!: ListEntryProductDto | null;

  @ApiProperty({
    type: ListEntryProductVersionDto,
    nullable: true,
    description: 'Set when the entry names a version the reader may see',
  })
  productVersion!: ListEntryProductVersionDto | null;
}

export class ListEntryMessageResponseDto {
  @ApiProperty({ type: ListEntryDto })
  entry!: ListEntryDto;

  @ApiProperty({ example: 'List entry added successfully' })
  message!: string;
}

export class ListEntriesResponseDto {
  @ApiProperty({ type: [ListEntryDto], description: "The list's entries, in their new order" })
  entries!: ListEntryDto[];
}

export class ListEntryDeletedResponseDto {
  @ApiProperty({ example: 'List entry removed successfully' })
  message!: string;
}
