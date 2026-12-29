import { GameType, ProductGameRole, ProductKind, Reach } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { ClientRequestIdProperty, ReachProperty, TransformAsSent, TransformTrimmedAsSent } from '@bge/shared';
import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsObject,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  MinLength,
  NotContains,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { ProductLinkInput } from '../product-writes';

export const PRODUCT_TITLE_MAX_LENGTH = 500;

/**
 * The longest new or changed description a product may be sent with, as for a
 * game: sanitizing runs within the request and takes time in proportion to the
 * length. The service holds a description to it, not validation, since a
 * product may already have a longer one, from an import, and a client sending
 * that back unchanged isn't refused (#1577).
 */
export const PRODUCT_DESCRIPTION_MAX_LENGTH = 20_000;

/** The most games one create may link (#1577). */
export const PRODUCT_GAME_LINKS_MAX = 100;

/** The largest value an integer column holds; above it, Prisma's write fails as a 500, not a 400. */
const INT32_MAX = 2 ** 31 - 1;

const PRODUCT_REACHES = [
  Reach.Public,
  Reach.ExtendedNetwork,
  Reach.FriendsOfFriends,
  Reach.Friends,
  Reach.Private,
] as const;

export type ProductReach = (typeof PRODUCT_REACHES)[number];

/**
 * A string read as sent, so a number is refused rather than turned into text,
 * and with no NUL character, which Postgres refuses in text.
 */
function StringAsSent(): PropertyDecorator {
  return applyDecorators(
    TransformAsSent(),
    IsString({ message: i18nValidationMessage('validation.isString') }),
    NotContains('\u0000', { message: i18nValidationMessage('validation.noNullCharacter') }),
  );
}

/** A product's title, trimmed before it is measured. */
export function ProductTitleRules(): PropertyDecorator {
  return applyDecorators(
    TransformTrimmedAsSent(),
    IsString({ message: i18nValidationMessage('validation.isString') }),
    MinLength(1, { message: i18nValidationMessage('validation.minLength') }),
    MaxLength(PRODUCT_TITLE_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') }),
    NotContains('\u0000', { message: i18nValidationMessage('validation.noNullCharacter') }),
  );
}

/**
 * A product's kind. Not null in the database, so `ValidateIf` rather than
 * `IsOptional`, which would let an explicit null through to a 500.
 */
export function ProductKindProperty(defaultKind?: ProductKind): PropertyDecorator {
  return applyDecorators(
    ApiPropertyOptional({
      enum: ProductKind,
      enumName: 'ProductKind',
      ...(defaultKind === undefined ? {} : { default: defaultKind }),
      description: 'What shape the product is',
    }),
    TransformAsSent(),
    ValidateIf((_, value) => value !== undefined),
    IsEnum(ProductKind, { message: i18nValidationMessage('validation.isEnum') }),
  );
}

/** A product's platform, by id; null means none. A create and a patch differ in what leaving it out does. */
export function ProductPlatformProperty(description: string): PropertyDecorator {
  return applyDecorators(
    ApiPropertyOptional({ type: String, nullable: true, description }),
    IsOptional(),
    StringAsSent(),
  );
}

/** A product's reach: every rung a product read rule serves. An update names no default. */
export function ProductReachProperty(defaultReach?: ProductReach): PropertyDecorator {
  return ReachProperty({
    reaches: PRODUCT_REACHES,
    default: defaultReach,
    description:
      'Who may read the product besides its creator. `Public`: every signed-in user. `ExtendedNetwork`: the ' +
      "creator's friends and everyone up to three friendship steps from the creator, unless a block stands " +
      "between the creator and the reader. `FriendsOfFriends`: the creator's friends and friends of friends, " +
      "unless a block stands between them. `Friends`: the creator's friends. `Private`: no one. Its versions " +
      'take the same reach.',
  });
}

/** One game a new product is linked to. */
export class ProductGameLinkInputDto implements ProductLinkInput {
  @ApiProperty({ description: 'A game you can read' })
  @StringAsSent()
  gameId!: string;

  @ApiProperty({
    enum: ProductGameRole,
    enumName: 'ProductGameRole',
    description:
      'What the product does for the game: it Plays it when owning it is enough to play, Adds to it, Supports it ' +
      'or is a Component of it.',
  })
  @IsEnum(ProductGameRole, { message: i18nValidationMessage('validation.isEnum') })
  role!: ProductGameRole;
}

/** A product a user makes of their own (#1577). */
export class CreateProductDto {
  @ApiProperty({
    description: `Title of the product, 1 to ${PRODUCT_TITLE_MAX_LENGTH} characters once spaces at either end are trimmed`,
    minLength: 1,
    maxLength: PRODUCT_TITLE_MAX_LENGTH,
  })
  @ProductTitleRules()
  title!: string;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Subtitle of the product' })
  @IsOptional()
  @StringAsSent()
  subtitle?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'Description of the product, in Markdown. Raw HTML is removed, and a link that is not http, https or mailto ' +
      `is reduced to its text. A new or changed description may be at most ${PRODUCT_DESCRIPTION_MAX_LENGTH} ` +
      'characters; the one a product already has is accepted unchanged, however long.',
  })
  @IsOptional()
  @StringAsSent()
  description?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'URL to an image of the product' })
  @IsOptional()
  @StringAsSent()
  image?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'URL to a thumbnail image' })
  @IsOptional()
  @StringAsSent()
  thumbnail?: string | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Year the product was published' })
  @IsOptional()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @IsPositive({ message: i18nValidationMessage('validation.isPositive') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  publishYear?: number | null;

  @ProductKindProperty(ProductKind.Other)
  kind?: ProductKind;

  @ApiPropertyOptional({
    enum: GameType,
    enumName: 'GameType',
    nullable: true,
    description: 'What the product is for, such as a tabletop RPG',
  })
  @TransformAsSent()
  @IsOptional()
  @IsEnum(GameType, { message: i18nValidationMessage('validation.isEnum') })
  gameType?: GameType | null;

  @ProductPlatformProperty(
    'The platform it is for. Left out, it is Tabletop; null means none, which a product with a Plays link cannot have.',
  )
  platformId?: string | null;

  @ProductReachProperty(Reach.Private)
  reach?: ProductReach;

  @ApiPropertyOptional({
    type: () => [ProductGameLinkInputDto],
    maxItems: PRODUCT_GAME_LINKS_MAX,
    description: 'The games it belongs to, each with what it does for that game. One link to a game.',
  })
  // Not `IsOptional`, which would let null through to a create that reads a list.
  @ValidateIf((_, value) => value !== undefined)
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @ArrayMaxSize(PRODUCT_GAME_LINKS_MAX, { message: i18nValidationMessage('validation.arrayMaxSize') })
  // @ValidateNested checks the entries of a list within the list, and an empty
  // one passes; IsObject refuses it.
  @ValidateNested({ each: true })
  @IsObject({ each: true, message: i18nValidationMessage('validation.each.isObject') })
  @Type(() => ProductGameLinkInputDto)
  games?: ProductGameLinkInputDto[];

  @ClientRequestIdProperty('product', 'A product deleted since is answered too.', { required: true })
  clientRequestId!: string;
}
