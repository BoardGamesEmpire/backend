import { WishlistPriority } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { LIST_ENTRY_MAX_NOTE_LENGTH } from '../list.constants';

/**
 * A list entry's wishlist priority. Shared with `UpdateListEntryDto`, which
 * also takes `null` to clear it.
 */
export function WishlistPriorityProperty({ nullable = false } = {}): PropertyDecorator {
  return applyDecorators(
    ApiPropertyOptional({
      enum: WishlistPriority,
      enumName: 'WishlistPriority',
      nullable,
      description:
        'How much the user wants the game or product, in BoardGameGeek’s five steps from `MustHave` to `DontBuy`. Only a ' +
        'wishlist’s entries take one; any other list answers code `LIST_PRIORITY_WISHLIST_ONLY`.' +
        (nullable ? ' Null clears it.' : ''),
    }),
    IsOptional(),
    IsEnum(WishlistPriority, { message: i18nValidationMessage('validation.isEnum') }),
  );
}

/**
 * A new entry names a game on any platform (`gameId`), one platform game
 * (`platformGameId`) or a product (`productId`), exactly one of the three: the
 * service answers `LIST_ENTRY_ONE_TARGET` otherwise (#1241, #1573). A release
 * needs the platform game it belongs to, and a product version its product.
 */
export class CreateListEntryDto {
  @ApiPropertyOptional({
    description: 'A game, on any platform. Give one of this, `platformGameId` and `productId`.',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  gameId?: string;

  @ApiPropertyOptional({
    description: 'One game on one platform. Give one of this, `gameId` and `productId`.',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  platformGameId?: string;

  @ApiPropertyOptional({
    description:
      'A product, such as a rulebook or a dice tower. Give one of this, `gameId` and `platformGameId`. A version ' +
      'of a product answers code `LIST_ENTRY_NAMES_VERSION`: name it as `productVersionId`.',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  productId?: string;

  @ApiPropertyOptional({
    description:
      'A version of the product. Only with `productId` (code `LIST_ENTRY_VERSION_NEEDS_PRODUCT`), and only one of ' +
      'its own versions (code `PRODUCT_VERSION_NOT_FOUND`).',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  productVersionId?: string;

  @ApiPropertyOptional({
    description:
      'A release of the platform game. Only with `platformGameId` (code `LIST_ENTRY_RELEASE_NEEDS_PLATFORM_GAME`), ' +
      'and only one of its own releases (code `LIST_ENTRY_RELEASE_MISMATCH`).',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  releaseId?: string;

  @ApiPropertyOptional({ description: 'Note, in Markdown, stored as written', maxLength: LIST_ENTRY_MAX_NOTE_LENGTH })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MaxLength(LIST_ENTRY_MAX_NOTE_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  note?: string;

  @WishlistPriorityProperty()
  priority?: WishlistPriority;
}
