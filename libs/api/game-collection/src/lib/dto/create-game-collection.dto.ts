import { GameMedium, Reach } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { ReachProperty } from '@bge/shared';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { CollectionEntryCopyDto } from './create-collection-copy.dto';

const COLLECTION_REACHES = [
  Reach.Private,
  Reach.Friends,
  Reach.FriendsOfFriends,
  Reach.ExtendedNetwork,
  Reach.Public,
] as const;
export type CollectionReach = (typeof COLLECTION_REACHES)[number];

/**
 * A collection entry's reach: every rung a collection read rule serves,
 * friends of friends (#496) and the extended network (#497) included. The owner's households see the entry
 * whatever its reach (#495). Shared with `UpdateGameCollectionDto`, which
 * names no default.
 */
export function CollectionReachProperty(defaultReach?: CollectionReach): PropertyDecorator {
  return ReachProperty({
    reaches: COLLECTION_REACHES,
    default: defaultReach,
    description:
      'Who may see this entry besides its owner and the households they share their games with. `Private`: ' +
      "no one. `Friends`: the owner's friends, unless the owner hides their collection from friends. " +
      "`FriendsOfFriends`: the owner's friends and friends of friends, unless a block stands between the " +
      'owner and the reader, and unless the owner hides their collection from friends. `ExtendedNetwork`: ' +
      'everyone up to three friendship steps from the owner, on the same two conditions. A reader who is no ' +
      'longer within three steps may keep access for a short while: usually seconds after an unfriend, up ' +
      'to a day after a user who linked them is deleted. `Public`: everyone on the server, anonymous users ' +
      'included.',
  });
}

/**
 * A new entry is for one platform game (`platformGameId`) or one product
 * (`productId`), never both and never neither: the service answers
 * `COLLECTION_ENTRY_ONE_TARGET` otherwise (#1573).
 */
export class CreateGameCollectionDto {
  @ApiPropertyOptional({
    description: 'The platform game to add to the collection. Give this or `productId`, not both.',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  platformGameId?: string;

  @ApiPropertyOptional({
    description:
      'The product to add to the collection. Give this or `platformGameId`, not both. Name the product itself: ' +
      'which version you own goes on the copy, as `productVersionId`.',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  productId?: string;

  @ApiProperty({ enum: GameMedium, description: 'Medium of the copy being added (Physical or Digital)' })
  @IsEnum(GameMedium, { message: i18nValidationMessage('validation.isEnum') })
  medium!: GameMedium;

  @ApiPropertyOptional({ description: 'Personal rating (1-10)' })
  @IsOptional()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(10, { message: i18nValidationMessage('validation.max') })
  rating?: number;

  @ApiPropertyOptional({ description: 'Personal comment about the game or product' })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  comment?: string;

  @ApiPropertyOptional({ description: 'Whether the game or product is a favorite' })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  favorite?: boolean;

  @ApiPropertyOptional({
    description:
      'Whether the user would play the game again. A product takes none (code COLLECTION_PLAY_AGAIN_ON_PRODUCT).',
  })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  playAgain?: boolean;

  @CollectionReachProperty(Reach.Private)
  reach?: CollectionReach;

  @ApiPropertyOptional({
    type: CollectionEntryCopyDto,
    description:
      'The copy this add acquires: the one copy of a new entry, or the new copy of an entry you removed. ' +
      'An entry you still own gets no copy, so of this only `clientRequestId` is read; add another copy through ' +
      'its copies instead.',
  })
  @IsOptional()
  @IsObject({ message: i18nValidationMessage('validation.isObject') })
  @ValidateNested()
  @Type(() => CollectionEntryCopyDto)
  copy?: CollectionEntryCopyDto;
}
