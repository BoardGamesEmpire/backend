import { ApiPropertyOptional } from '@nestjs/swagger';
import { ValidateIf } from 'class-validator';
import type { UpdateStoreInput } from '../store.service';
import {
  STORE_NAME_MAX_LENGTH,
  STORE_SITE_URL_MAX_LENGTH,
  StoreNameRules,
  StoreSiteUrlRules,
} from './create-store.dto';

/**
 * A server admin's edit to a store (#933): a new name, a new site address, or
 * both. A field left out stays as it is; `null` clears the site address. An
 * edit must name at least one field. Retiring a store and bringing it back
 * have routes of their own.
 */
export class UpdateStoreDto implements UpdateStoreInput {
  @ApiPropertyOptional({
    description:
      `A new name, 1 to ${STORE_NAME_MAX_LENGTH} characters once spaces at either end are trimmed. No two stores ` +
      'share a name, whatever its case; a store may take its own name in other capitals.',
    minLength: 1,
    maxLength: STORE_NAME_MAX_LENGTH,
  })
  // A store always has a name, so `null` is refused, not skipped (#933).
  @ValidateIf((_, value) => value !== undefined)
  @StoreNameRules()
  name?: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: STORE_SITE_URL_MAX_LENGTH,
    description: 'A new website for the store, an https address, or null to remove it. The server never fetches it.',
  })
  @StoreSiteUrlRules()
  siteUrl?: string | null;
}
