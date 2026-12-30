import { i18nValidationMessage } from '@bge/i18n';
import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { EXTERNAL_ID_MAX_LENGTH, trimmed } from './external-id';

/** Most products one import may ask for (#1576). */
export const MAX_IMPORT_PRODUCTS = 100;

export class ImportProductDto {
  @ApiProperty({ description: 'The DataGateway to import the product from', maxLength: EXTERNAL_ID_MAX_LENGTH })
  @MaxLength(EXTERNAL_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @trimmed
  gatewayId!: string;

  @ApiProperty({ description: "The product's id at the DataGateway", maxLength: EXTERNAL_ID_MAX_LENGTH })
  @MaxLength(EXTERNAL_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @trimmed
  externalId!: string;
}

export class ProductImportStartDto {
  @ApiProperty({
    description:
      'Links live events back to the originating search session, and makes the request safe to send again (#900). ' +
      'A repeat of the same products, in any order, starts nothing and answers with the first import, even if its ' +
      'search language differs. The same id with different products is refused with 409 IMPORT_CORRELATION_ID_REUSED.',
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
  // message would replace the coded refusal.
  @ApiProperty({
    type: () => [ImportProductDto],
    description:
      `The products to import, from one DataGateway or several. At most ${MAX_IMPORT_PRODUCTS}: more is refused ` +
      'with 400 IMPORT_TOO_MANY_PRODUCTS. A product listed twice is imported once.',
  })
  // @ValidateNested checks the entries of a list within the list, and an empty
  // one passes; IsObject refuses it (#122).
  @ValidateNested({ each: true })
  @IsObject({ each: true, message: i18nValidationMessage('validation.each.isObject') })
  @Type(() => ImportProductDto)
  @ArrayNotEmpty({ message: i18nValidationMessage('validation.arrayNotEmpty') })
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  products!: ImportProductDto[];
}

/** The job that imports one of the products a request asked for. */
export class ImportProductJobDto {
  @ApiProperty()
  gatewayId!: string;

  @ApiProperty()
  externalId!: string;

  @ApiProperty({ description: "The product's jobId in GET /games/import/{batchId}" })
  jobId!: string;
}

export class ProductImportStartResponseDto {
  @ApiProperty()
  message!: string;

  @ApiProperty({ format: 'uuid', description: 'Poll GET /games/import/{batchId} with it' })
  batchId!: string;

  @ApiProperty({ format: 'uuid' })
  correlationId!: string;

  @ApiProperty({
    type: [ImportProductJobDto],
    description:
      'One per product asked for, in the order asked. The games a product is linked to get their jobs later, once ' +
      'it is imported: read those from GET /games/import/{batchId}.',
  })
  jobs!: ImportProductJobDto[];
}
