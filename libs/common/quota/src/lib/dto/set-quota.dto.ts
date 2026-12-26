import { QuotaPeriod } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsEnum, IsNumberString, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';

/**
 * Body for `PATCH /quotas/:scope/:scopeId/:resource`. Scope, scope target,
 * and resource come from the route; this carries the quota itself.
 *
 * `limit` is a non-negative integer *string* — bigint cannot be expressed in
 * JSON without precision loss, so it crosses the wire as a decimal string and
 * the service parses it to bigint.
 */
export class SetQuotaDto {
  @ApiPropertyOptional({
    description: 'Non-negative integer limit as a decimal string (bigint). Required on create, optional when updating.',
    example: '5368709120',
  })
  @IsOptional()
  @IsNumberString({ no_symbols: true }, { message: i18nValidationMessage('validation.nonNegativeIntegerString') })
  limit?: string;

  @ApiPropertyOptional({
    enum: QuotaPeriod,
    enumName: 'QuotaPeriod',
    description:
      'How far back a rolling quota counts: the last 24 hours, 7 days or 30 days. Left out, a new quota takes its ' +
      "resource's default and an existing one keeps its own. A quota on a total takes none, and is refused with 400 " +
      'QUOTA_PERIOD_NOT_APPLICABLE. `GET /quotas/resources` says which resources are rolling.',
  })
  @ValidateIf((dto: SetQuotaDto) => dto.period !== undefined)
  @IsEnum(QuotaPeriod, { message: i18nValidationMessage('validation.isEnum') })
  period?: QuotaPeriod;

  @ApiPropertyOptional({ description: 'Warn-but-allow instead of hard block. Defaults to false (hard block).' })
  @ValidateIf((dto: SetQuotaDto) => dto.softOverage !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  softOverage?: boolean;

  @ApiPropertyOptional({
    description: 'Master switch. False switches the quota off without deleting it. Defaults to true.',
  })
  @ValidateIf((dto: SetQuotaDto) => dto.enforced !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  enforced?: boolean;

  @ApiPropertyOptional({ description: 'Why this quota exists — UI reminder.' })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MaxLength(280, { message: i18nValidationMessage('validation.maxLength') })
  description?: string;
}
