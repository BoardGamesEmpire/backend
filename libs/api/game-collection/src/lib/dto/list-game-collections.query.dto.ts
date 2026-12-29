import { GameMedium } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { CappedPaginationQueryDto, TransformBoolean } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsDate, IsEnum, IsNotEmpty, IsOptional, IsString } from 'class-validator';

/** Page-size ceiling because collections join platform/game rows. */
const GAME_COLLECTION_MAX_PAGE_SIZE = 100;

// Build the capped base once and share it: each factory call mints a distinct
// anonymous class, so calling it per-DTO would give the two queries unrelated
// base types and duplicate their Swagger schema / reflection metadata.
class GameCollectionPaginationQueryDto extends CappedPaginationQueryDto(GAME_COLLECTION_MAX_PAGE_SIZE) {}

/** The `storeId` filter both collection lists take (#933). */
const STORE_ID_DESCRIPTION =
  'Only entries with a copy, still owned, bought from this store (an id from GET /stores). A copy removed or ' +
  'taken back does not match. A store id that names no store matches nothing: the page is empty, not an error.';

/** The `favorite` filter both collection lists take (#1980). */
const FAVORITE_DESCRIPTION =
  '`true` returns only favorites. `false` returns only entries marked as not a favorite: one never marked either ' +
  'way matches neither.';

export class ListGameCollectionsQueryDto extends GameCollectionPaginationQueryDto {
  @ApiPropertyOptional({
    description: 'Include removed (previously owned) entries alongside active ones',
    default: false,
  })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  includeDeleted?: boolean;

  @ApiPropertyOptional({
    description: 'Return only removed (previously owned) entries — the resurrection view',
    default: false,
  })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  deletedOnly?: boolean;

  @ApiPropertyOptional({ enum: GameMedium, description: 'Filter by medium' })
  @IsOptional()
  @IsEnum(GameMedium, { message: i18nValidationMessage('validation.isEnum') })
  medium?: GameMedium;

  @ApiPropertyOptional({
    type: String,
    description: `${STORE_ID_DESCRIPTION} A removed entry has no owned copy, so with deletedOnly the filter matches nothing.`,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  storeId?: string;

  @ApiPropertyOptional({ description: FAVORITE_DESCRIPTION })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  favorite?: boolean;

  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    description:
      'Only entries changed at or after this time, for catching up on changes (combine with includeDeleted). ' +
      'An entry counts as changed when it did or a value it embeds did: the game, its platform game and ' +
      "platform, the release each copy names as its edition, the store each copy names, and an expansion's " +
      'links and their base games. ' +
      "A copy added, edited or removed changes its entry, so a copy's change of edition resends the row, " +
      "and a base game that gains a platform game counts as a change to its add-ons' entries. These changes " +
      "are not seen: a link deleted outright, as when its base game is deleted; a base game's platform game " +
      'deleted outright; a release deleted outright, which leaves the copies that named it with no edition; ' +
      "and a change to the viewer's friendships, blocks, shares or household memberships that decides " +
      'whether they may open a base game. Reload in full to pick those up (#1391, #1231, #933).',
  })
  @IsOptional()
  @IsDate({ message: i18nValidationMessage('validation.isDate') })
  @Type(() => Date)
  updatedSince?: Date;
}

/** Query for viewing another user's collection — no tombstone access. */
export class ListUserGameCollectionsQueryDto extends GameCollectionPaginationQueryDto {
  @ApiPropertyOptional({ enum: GameMedium, description: 'Filter by medium' })
  @IsOptional()
  @IsEnum(GameMedium, { message: i18nValidationMessage('validation.isEnum') })
  medium?: GameMedium;

  @ApiPropertyOptional({
    type: String,
    description: `${STORE_ID_DESCRIPTION} Only entries you may see are matched.`,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  storeId?: string;

  @ApiPropertyOptional({ description: `${FAVORITE_DESCRIPTION} Only entries you may see are matched.` })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  favorite?: boolean;
}
