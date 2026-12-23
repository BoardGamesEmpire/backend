import { i18nValidationMessage } from '@bge/i18n';
import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

/** `GET /api/privacy-policy` (#934). */
export class PrivacyPolicyQueryDto {
  @ApiPropertyOptional({
    description:
      "The language tag to read the policy in, such as `de` or `pt-BR`. It is tried before a signed-in reader's stored language and `Accept-Language`, " +
      'and a regional tag matches its base language. A language the policy is not available in, or a value ' +
      'that is not a language tag, falls back to the stored language, then `Accept-Language`, then English, instead of failing.',
    maxLength: LANGUAGE_TAG_MAX_LENGTH,
    example: 'de',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MaxLength(LANGUAGE_TAG_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  lang?: string;
}
