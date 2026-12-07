import { i18nValidationMessage } from '@bge/i18n';
import { ClientRequestIdProperty, TransformAsSent } from '@bge/shared';
import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, IsUrl, MaxLength, MinLength, NotContains } from 'class-validator';
import type { CreateStoreInput } from '../store.service';

/** The longest store name, counted once spaces at either end are trimmed (#933). */
export const STORE_NAME_MAX_LENGTH = 100;

/** The longest site address a store takes (#933). */
export const STORE_SITE_URL_MAX_LENGTH = 2048;

/**
 * A store name as it is stored (#933): trimmed, and in Unicode's composed form
 * (NFC). "Café" can arrive as one character for "é" or as "e" and a combining
 * accent. The two look and read the same, but the name's unique index compares
 * bytes, so without one form a server admin could add both.
 */
export function normalizeStoreName(name: string): string {
  return name.trim().normalize('NFC');
}

/**
 * Property decorators for a store's name (#933): read as sent and normalized
 * by `normalizeStoreName`, so a number is refused rather than turned into a
 * name, spaces neither make a name nor push one past the limit, and the length
 * counted is the stored name's.
 */
export function StoreNameRules(): PropertyDecorator {
  return applyDecorators(
    Transform(({ obj, key }: { key: string; obj: Record<string, unknown> }): unknown => {
      const sent = obj[key];

      return typeof sent === 'string' ? normalizeStoreName(sent) : sent;
    }),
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
    // `IsUrl` accepts a NUL byte in the path, and Postgres refuses it in text,
    // so without this check the write would fail as a database error (#933).
    NotContains('\u0000', { message: i18nValidationMessage('validation.noNullCharacter') }),
  );
}

/** A store a server admin adds (#933). It is added without a key: the seed gives the keys. */
export class CreateStoreDto implements CreateStoreInput {
  @ApiProperty({
    description:
      `The store name, 1 to ${STORE_NAME_MAX_LENGTH} characters once spaces at either end are trimmed. No two ` +
      'stores share a name, whatever its case. Accented letters are stored in one form, so a name typed ' +
      'with a combining accent is the same name.',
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

  @ClientRequestIdProperty(
    'store',
    'A repeat is not audited again. Without a key, a repeated add is refused with STORE_NAME_TAKEN.',
  )
  clientRequestId?: string;
}
