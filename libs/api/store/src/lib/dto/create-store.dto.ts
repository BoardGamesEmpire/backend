import { i18nValidationMessage } from '@bge/i18n';
import { TransformAsSent, TransformTrimmedAsSent } from '@bge/shared';
import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsUrl, MaxLength, MinLength, NotContains } from 'class-validator';
import type { CreateStoreInput } from '../store.service';

/** The longest store name, counted once spaces at either end are trimmed (#933). */
export const STORE_NAME_MAX_LENGTH = 100;

/** The longest site address a store takes (#933). */
export const STORE_SITE_URL_MAX_LENGTH = 2048;

/**
 * Property decorators for a store's name (#933): read as sent and trimmed, so
 * a number is refused rather than turned into a name, and spaces neither make
 * a name nor push one past the limit.
 */
export function StoreNameRules(): PropertyDecorator {
  return applyDecorators(
    TransformTrimmedAsSent(),
    IsString({ message: i18nValidationMessage('validation.isString') }),
    MinLength(1, { message: i18nValidationMessage('validation.minLength') }),
    MaxLength(STORE_NAME_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') }),
    NotContains('\u0000', { message: i18nValidationMessage('validation.noNullCharacter') }),
  );
}

/**
 * Property decorators for a store's site address (#933): read as sent, https
 * only, so a reader who follows it never leaves an encrypted connection. The
 * server stores and returns it, and never fetches it. It carries no user name
 * or password: the store list shows it to anyone, and since the server never
 * fetches it, it never needs them. `null` and a missing field skip the checks:
 * the store has no site address.
 */
export function StoreSiteUrlRules(): PropertyDecorator {
  return applyDecorators(
    TransformAsSent(),
    IsOptional(),
    IsString({ message: i18nValidationMessage('validation.isString') }),
    MaxLength(STORE_SITE_URL_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') }),
    IsUrl(
      { protocols: ['https'], require_protocol: true, disallow_auth: true },
      { message: i18nValidationMessage('validation.isUrl') },
    ),
  );
}

/** A store a server admin adds (#933). It is added without a key: the seed gives the keys. */
export class CreateStoreDto implements CreateStoreInput {
  @ApiProperty({
    description:
      `The store name, 1 to ${STORE_NAME_MAX_LENGTH} characters once spaces at either end are trimmed. No two ` +
      'stores share a name, whatever its case.',
    minLength: 1,
    maxLength: STORE_NAME_MAX_LENGTH,
    example: 'Humble Store',
  })
  @StoreNameRules()
  name!: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: STORE_SITE_URL_MAX_LENGTH,
    description:
      'The store’s website, an https address. Leave it out, or send null, for none. The server never fetches it.',
    example: 'https://www.humblebundle.com/store',
  })
  @StoreSiteUrlRules()
  siteUrl?: string | null;
}
