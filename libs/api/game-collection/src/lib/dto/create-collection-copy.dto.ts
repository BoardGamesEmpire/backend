import { GameCondition } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { ClientRequestIdProperty } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsNotEmpty, IsObject, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { MoneyDto } from './money.dto';
import { IsPartialDate } from './partial-date.decorator';

/** The longest "where from" a copy keeps, in characters (#1231). */
export const COPY_ACQUIRED_FROM_MAX_LENGTH = 200;

/** The longest note a copy keeps, in characters (#1231). */
export const COPY_NOTE_MAX_LENGTH = 10000;

/**
 * One copy of a game or a product, as a user describes it when they add it
 * (#1231): its edition or product version (#1573), its condition, the store a digital copy was bought from (#933), its
 * acquisition, what it is worth, and a note. Every field is optional, and one
 * left out is unknown. Whether the acquisition date has come yet, whether a
 * currency is a real one, whether the edition is a release of the entry's
 * platform game or the version one of its product, and whether the store may
 * be chosen are the service's to
 * judge, where a refusal can carry its own code.
 *
 * Both adds that make a copy take it with the key that makes them safe to
 * repeat: {@link CreateCollectionCopyDto} and {@link CollectionEntryCopyDto}.
 */
export class CollectionCopyDescriptionDto {
  @ApiPropertyOptional({
    description:
      "The copy's edition: a release of the entry's platform game. A copy of a product has none " +
      '(code COLLECTION_RELEASE_NEEDS_GAME).',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  releaseId?: string;

  @ApiPropertyOptional({
    description:
      'Which version of the product this copy is, such as one printing or format. Only for a copy of a product (code ' +
      'COLLECTION_VERSION_NEEDS_PRODUCT), and only one of its own versions that you can read (code PRODUCT_VERSION_NOT_FOUND).',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  productVersionId?: string;

  @ApiPropertyOptional({
    enum: GameCondition,
    description: 'The condition of a physical copy. A digital copy has none (code COLLECTION_CONDITION_DIGITAL).',
  })
  @IsOptional()
  @IsEnum(GameCondition, { message: i18nValidationMessage('validation.isEnum') })
  condition?: GameCondition;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'Where a digital copy was bought, from GET /stores. A physical copy has none (code COLLECTION_STORE_PHYSICAL); ' +
      'an unknown store (code STORE_NOT_FOUND) or a retired one (code STORE_RETIRED) is refused.',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  storeId?: string | null;

  @ApiPropertyOptional({
    description:
      'When the copy was acquired, as exactly as known: a year (`2019`), a month (`2019-03`) or a day ' +
      '(`2019-03-02`). Left out, the date is unknown. A day that hasn’t begun anywhere on Earth yet is refused ' +
      '(code COLLECTION_DATE_IN_FUTURE). ' +
      'Only you see it.',
    example: '2019-03',
  })
  @IsOptional()
  @IsPartialDate()
  acquiredOn?: string;

  @ApiPropertyOptional({
    description: 'Where the copy came from, in your own words: a shop, a friend, a trade. Only you see it.',
    maxLength: COPY_ACQUIRED_FROM_MAX_LENGTH,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MaxLength(COPY_ACQUIRED_FROM_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  acquiredFrom?: string;

  @ApiPropertyOptional({
    type: MoneyDto,
    description:
      'What was paid for the copy. Only you see it. An unknown currency is refused ' +
      '(code COLLECTION_CURRENCY_UNKNOWN).',
  })
  @IsOptional()
  @IsObject({ message: i18nValidationMessage('validation.isObject') })
  @ValidateNested()
  @Type(() => MoneyDto)
  pricePaid?: MoneyDto;

  @ApiPropertyOptional({
    type: MoneyDto,
    description:
      'What the copy is worth now, as you value it. Only you see it. An unknown currency is refused ' +
      '(code COLLECTION_CURRENCY_UNKNOWN).',
  })
  @IsOptional()
  @IsObject({ message: i18nValidationMessage('validation.isObject') })
  @ValidateNested()
  @Type(() => MoneyDto)
  currentValue?: MoneyDto;

  @ApiPropertyOptional({
    description: 'A note about the copy, kept as written, in Markdown. Only you see it.',
    maxLength: COPY_NOTE_MAX_LENGTH,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MaxLength(COPY_NOTE_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  note?: string;
}

/** What each key of a collection entry's adds is unique within (#1231). */
export const KEY_SCOPE = 'collection entry';

/** What the repeat of an add to an entry the user already has still needs (#1288). */
export const KEYED_ENTRY_UPDATE =
  'The repeat still needs permission to update the entry: a user or API key refused that since is refused the ' +
  'repeat too.';

/**
 * The body of `POST /game-collections/:id/copies` (#1231): a copy as the user
 * describes it, and the key that makes the add safe to repeat (#252). A
 * correction of the copy takes no key, so `UpdateCollectionCopyDto` has none.
 */
export class CreateCollectionCopyDto extends CollectionCopyDescriptionDto {
  @ClientRequestIdProperty(
    'copy',
    'The same key sent to another entry adds a ' +
      "copy there. A repeat answers the copy as it stands now, even one you've removed " +
      'since, and adds no copy, so it never meets the most copies an entry holds. Adding the game or product ' +
      '(`POST /game-collections`) shares the entry’s keys, so a key used there may answer the copy that add made.',
    { permission: KEYED_ENTRY_UPDATE, scope: KEY_SCOPE },
  )
  clientRequestId?: string;
}

/**
 * The `copy` of `POST /game-collections` (#1613): a copy as the user describes
 * it, and the key that makes the add safe to repeat (#252). An entry still
 * owned gets no copy from a repeat anyway, but only the key says which copy an
 * add made, and keeps a repeat from bringing back an entry removed since. A
 * key is unique within its entry, and this add and the copy add
 * ({@link CreateCollectionCopyDto}) share the entry's keys, so each finds the
 * copy the other made.
 */
export class CollectionEntryCopyDto extends CollectionCopyDescriptionDto {
  @ClientRequestIdProperty(
    'collection entry',
    'The key is kept on the copy the add makes, and the same key sent for another game, product or medium adds that one. ' +
      'Adding a copy to the entry (`POST /game-collections/:id/copies`) ' +
      'shares the entry’s keys, so a key used there is found here too. An add that makes no copy, because you ' +
      'still owned the entry, keeps no key, so its repeat is an ordinary add: while you still own the entry it writes ' +
      'the fields it sends again, rating included, and after the entry is removed it acquires the entry again.',
    {
      payload:
        "A repeat that finds its key ignores its payload: it makes no copy, doesn't bring back an entry removed " +
        'since, and writes none of the fields it sends.',
      permission:
        'The repeat still needs permission to create an entry, and to update the one the first request made or ' +
        'found: an API key that may only create entries is refused the repeat.',
      scope: KEY_SCOPE,
    },
  )
  clientRequestId?: string;
}
