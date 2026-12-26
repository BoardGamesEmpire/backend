import { i18nValidationMessage } from '@bge/i18n';
import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/** Most games one import may ask for, its expansions included (#122). */
export const MAX_IMPORT_GAMES = 1_000;

const EXTERNAL_ID_MAX_LENGTH = 128;

const trim = (value: unknown): unknown => (typeof value === 'string' ? value.trim() : value);
const trimmed = Transform(({ value }) => trim(value));
const eachTrimmed = Transform(({ value }) => (Array.isArray(value) ? value.map(trim) : value));

export class ImportGameDto {
  @ApiProperty({ description: 'The DataGateway to import the game from', maxLength: EXTERNAL_ID_MAX_LENGTH })
  @MaxLength(EXTERNAL_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @trimmed
  gatewayId!: string;

  @ApiProperty({ description: "The game's id at the DataGateway", maxLength: EXTERNAL_ID_MAX_LENGTH })
  @MaxLength(EXTERNAL_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @trimmed
  externalId!: string;

  @ApiPropertyOptional({
    type: [String],
    description: 'Ids, at the same DataGateway, of the expansions to import with the game. Leave out for none.',
  })
  @MaxLength(EXTERNAL_ID_MAX_LENGTH, { each: true, message: i18nValidationMessage('validation.each.maxLength') })
  @IsNotEmpty({ each: true, message: i18nValidationMessage('validation.each.isNotEmpty') })
  @IsString({ each: true, message: i18nValidationMessage('validation.each.isString') })
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @IsOptional()
  @eachTrimmed
  expansionExternalIds?: string[];
}

export class ImportStartDto {
  @ApiProperty({
    description:
      'Links live events back to the originating search session, and makes the request safe to send again (#900). ' +
      'A repeat of the same games and expansions, in any order, starts nothing and answers with the first import, ' +
      'even if its search language differs. The same id with different games is refused with 409 IMPORT_CORRELATION_ID_REUSED.',
    format: 'uuid',
  })
  @IsUUID(undefined, { message: i18nValidationMessage('validation.isUUID') })
  correlationId!: string;

  @ApiPropertyOptional({
    description:
      'The language to ask the DataGateways in, as a language tag such as "pt-BR". A DataGateway may ignore it. ' +
      "Leave it out to import in the DataGateway's own default.",
    maxLength: LANGUAGE_TAG_MAX_LENGTH,
    nullable: true,
    type: String,
  })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsOptional()
  @MaxLength(LANGUAGE_TAG_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  searchLanguage?: string | null;

  // No ArrayMaxSize: class-validator checks every entry even so, and its
  // message would replace the coded refusal, which counts expansions too.
  @ApiProperty({
    type: () => [ImportGameDto],
    description:
      `The games to import, from one DataGateway or several. At most ${MAX_IMPORT_GAMES}, counting expansions: ` +
      'more is refused with 400 IMPORT_TOO_MANY_GAMES. A game listed twice is imported once, with the expansions of both.',
  })
  // @ValidateNested checks the entries of a list within the list, and an empty
  // one passes; IsObject refuses it (#122).
  @ValidateNested({ each: true })
  @IsObject({ each: true, message: i18nValidationMessage('validation.each.isObject') })
  @Type(() => ImportGameDto)
  @ArrayNotEmpty({ message: i18nValidationMessage('validation.arrayNotEmpty') })
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  games!: ImportGameDto[];
}

/** The job that imports one of the games a request asked for. */
export class ImportGameJobDto {
  @ApiProperty()
  gatewayId!: string;

  @ApiProperty()
  externalId!: string;

  @ApiProperty({ description: "The game's jobId in GET /games/import/{batchId}" })
  jobId!: string;
}

export class ImportStartResponseDto {
  @ApiProperty()
  message!: string;

  @ApiProperty({ format: 'uuid', description: 'Poll GET /games/import/{batchId} with it' })
  batchId!: string;

  @ApiProperty({ format: 'uuid' })
  correlationId!: string;

  @ApiProperty({
    type: [ImportGameJobDto],
    description:
      'One per game asked for, in the order asked. Expansions get their jobs later, once their game is imported: ' +
      'read those from GET /games/import/{batchId}.',
  })
  jobs!: ImportGameJobDto[];
}

export class ImportJobProgressDto {
  @IsString({ message: i18nValidationMessage('validation.isString') })
  batchId!: string;

  @IsString({ message: i18nValidationMessage('validation.isString') })
  jobId!: string;

  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @IsOptional()
  complete?: boolean;
}
