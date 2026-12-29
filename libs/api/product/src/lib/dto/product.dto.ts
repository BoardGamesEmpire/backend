import {
  ArtistRole,
  ContentType,
  DesignerRole,
  GameType,
  PlatformType,
  ProductGameRole,
  ProductKind,
  PublisherRole,
  Reach,
} from '@bge/database';
import type { I18nMessage } from '@bge/i18n';
import { ApiProperty } from '@nestjs/swagger';

/** A publisher, designer or artist: its id and name. */
export class ProductCreditNameDto {
  @ApiProperty({ description: 'Unique identifier' })
  id!: string;

  @ApiProperty({ description: 'Name' })
  name!: string;
}

export class ProductPublisherDto {
  @ApiProperty({ description: 'Unique identifier of this credit' })
  id!: string;

  @ApiProperty({ enum: PublisherRole, enumName: 'PublisherRole', description: 'What the publisher did' })
  role!: PublisherRole;

  @ApiProperty({ type: () => ProductCreditNameDto })
  publisher!: ProductCreditNameDto;
}

export class ProductDesignerDto {
  @ApiProperty({ description: 'Unique identifier of this credit' })
  id!: string;

  @ApiProperty({ enum: DesignerRole, enumName: 'DesignerRole', description: 'What the designer did' })
  role!: DesignerRole;

  @ApiProperty({ type: () => ProductCreditNameDto })
  designer!: ProductCreditNameDto;
}

export class ProductArtistDto {
  @ApiProperty({ description: 'Unique identifier of this credit' })
  id!: string;

  @ApiProperty({ enum: ArtistRole, enumName: 'ArtistRole', description: 'What the artist did' })
  role!: ArtistRole;

  @ApiProperty({ type: () => ProductCreditNameDto })
  artist!: ProductCreditNameDto;
}

export class ProductPlatformDto {
  @ApiProperty({ description: 'Unique platform identifier' })
  id!: string;

  @ApiProperty({ description: 'Name of the platform' })
  name!: string;

  @ApiProperty({ type: String, nullable: true, description: 'Short name of the platform' })
  abbreviation!: string | null;

  @ApiProperty({ enum: PlatformType, enumName: 'PlatformType', description: 'Kind of platform' })
  platformType!: PlatformType;
}

export class ProductLanguageDto {
  @ApiProperty({ description: 'The BCP 47 language tag, such as `en-US`' })
  tag!: string;

  @ApiProperty({ description: 'The language’s name in English' })
  name!: string;

  @ApiProperty({ type: String, nullable: true, description: 'The language’s name in itself' })
  nativeName!: string | null;
}

/** A version of a product: one printing or format of it. */
export class ProductVersionDto {
  @ApiProperty({ description: 'Unique product identifier' })
  id!: string;

  @ApiProperty({ description: 'Title of the version' })
  title!: string;

  @ApiProperty({ type: String, nullable: true })
  subtitle!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Thumbnail image URL' })
  thumbnail!: string | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Year this version was published' })
  publishYear!: number | null;

  @ApiProperty({ type: String, nullable: true, description: 'Such as hardcover or PDF' })
  format!: string | null;

  @ApiProperty({ type: String, nullable: true })
  isbn13!: string | null;

  @ApiProperty({ type: String, nullable: true })
  isbn10!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  pageCount!: number | null;

  @ApiProperty({ type: String, nullable: true, description: 'The publisher’s code for this version' })
  productCode!: string | null;

  @ApiProperty({ type: () => [ProductLanguageDto], description: 'In language tag order' })
  languages!: ProductLanguageDto[];
}

/** A game the product is linked to, as much as a list needs. */
export class ProductLinkedGameDto {
  @ApiProperty({ description: 'Unique game identifier' })
  id!: string;

  @ApiProperty({ description: 'Title of the game' })
  title!: string;

  @ApiProperty({ type: String, nullable: true, description: 'Thumbnail image URL' })
  thumbnail!: string | null;

  @ApiProperty({ enum: ContentType, enumName: 'ContentType' })
  contentType!: ContentType;

  @ApiProperty({ enum: GameType, enumName: 'GameType', nullable: true })
  gameType!: GameType | null;
}

export class ProductGameLinkDto {
  @ApiProperty({
    enum: ProductGameRole,
    enumName: 'ProductGameRole',
    description:
      'What the product does for the game: it Plays it when owning it is enough to play, Adds to it, Supports it ' +
      'or is a Component of it.',
  })
  role!: ProductGameRole;

  @ApiProperty({ type: () => ProductLinkedGameDto })
  game!: ProductLinkedGameDto;
}

/** A product as `GET /products/:id` answers it (#1571). */
export class ProductDetailDto {
  @ApiProperty({ description: 'Unique product identifier' })
  id!: string;

  @ApiProperty({ description: 'Title of the product' })
  title!: string;

  @ApiProperty({ type: String, nullable: true })
  subtitle!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Long-form description, in Markdown. Render it with raw HTML turned off.',
  })
  description!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Full image URL' })
  image!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Thumbnail image URL' })
  thumbnail!: string | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Year the product was published' })
  publishYear!: number | null;

  @ApiProperty({ enum: ProductKind, enumName: 'ProductKind', description: 'What shape the product is' })
  kind!: ProductKind;

  @ApiProperty({ enum: Reach, enumName: 'Reach', description: 'Who may read the product besides its creator' })
  reach!: Reach;

  @ApiProperty({ type: String, nullable: true, description: 'For a version, the id of its main product' })
  parentId!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'ID of the user who created the product' })
  createdById!: string | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Average rating from a DataGateway' })
  averageRating!: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Bayesian rating from a DataGateway' })
  bayesRating!: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Number of ratings behind them' })
  ratingsCount!: number | null;

  @ApiProperty({ type: String, nullable: true, description: 'Such as hardcover or PDF. On versions only.' })
  format!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'On versions only' })
  isbn13!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'On versions only' })
  isbn10!: string | null;

  @ApiProperty({ type: Number, nullable: true, description: 'On versions only' })
  pageCount!: number | null;

  @ApiProperty({ type: String, nullable: true, description: 'The publisher’s code. On versions only.' })
  productCode!: string | null;

  @ApiProperty({
    enum: GameType,
    enumName: 'GameType',
    nullable: true,
    description: 'What the product is for, such as a tabletop RPG. A version shows its main product’s.',
  })
  gameType!: GameType | null;

  @ApiProperty({
    type: () => ProductPlatformDto,
    nullable: true,
    description: 'The platform it is for. A version shows its main product’s.',
  })
  platform!: ProductPlatformDto | null;

  @ApiProperty({ type: () => [ProductLanguageDto], description: 'In language tag order' })
  languages!: ProductLanguageDto[];

  @ApiProperty({ type: () => [ProductPublisherDto] })
  publishers!: ProductPublisherDto[];

  @ApiProperty({ type: () => [ProductDesignerDto] })
  designers!: ProductDesignerDto[];

  @ApiProperty({ type: () => [ProductArtistDto] })
  artists!: ProductArtistDto[];

  @ApiProperty({
    type: () => [ProductGameLinkDto],
    description:
      'The games it is linked to that you can read, by title, then game id. A version shows its main product’s.',
  })
  games!: ProductGameLinkDto[];

  @ApiProperty({
    type: () => [ProductVersionDto],
    description: 'Its live versions, by publish year with unknown years last, then id. Empty for a version.',
  })
  versions!: ProductVersionDto[];
}

/** The body of `GET /products/:id`. */
export class ProductResponseDto {
  @ApiProperty({ type: () => ProductDetailDto })
  product!: ProductDetailDto;
}

/** The body every product write answers (#1577). */
export class ProductWriteResponseDto {
  @ApiProperty({ type: String, description: 'What happened, in the caller’s language' })
  message!: I18nMessage;

  @ApiProperty({
    type: () => ProductDetailDto,
    description: 'The product as written, with the links and versions the caller may read',
  })
  product!: ProductDetailDto;
}
