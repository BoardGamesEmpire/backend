import type { ProductKind } from '@bge/database';
import { ApiPropertyOptional, OmitType, PartialType, PickType } from '@nestjs/swagger';
import { ValidateIf } from 'class-validator';
import type { ProductReach } from './create-product.dto';
import {
  CreateProductDto,
  PRODUCT_TITLE_MAX_LENGTH,
  ProductGameLinkInputDto,
  ProductKindProperty,
  ProductPlatformProperty,
  ProductReachProperty,
  ProductTitleRules,
} from './create-product.dto';

/**
 * A patch to a product (#1577). Each field is optional, and `null` clears a
 * nullable one. A product's links to games have routes of their own.
 *
 * `title`, `kind` and `reach` are redeclared rather than inherited, as for a
 * game (#1275): `PartialType` adds `IsOptional`, which skips `null` as well as
 * a missing key, so `null` would reach a non-nullable column as a 500.
 * `platformId` is redeclared for its description: a create's says that leaving
 * it out means Tabletop, which a patch does not do.
 */
export class UpdateProductDto extends PartialType(
  OmitType(CreateProductDto, ['games', 'clientRequestId', 'title', 'kind', 'platformId', 'reach'] as const),
) {
  @ApiPropertyOptional({ description: 'Title of the product', minLength: 1, maxLength: PRODUCT_TITLE_MAX_LENGTH })
  @ValidateIf((_, value) => value !== undefined)
  @ProductTitleRules()
  title?: string;

  @ProductKindProperty()
  kind?: ProductKind;

  @ProductPlatformProperty(
    'The platform it is for. Left out, it stays as it is; null clears it, which a product with a Plays link does not allow.',
  )
  platformId?: string | null;

  @ProductReachProperty()
  reach?: ProductReach;
}

/** What a product does for one game it is linked to (#1577). The game is named by the path. */
export class SetProductGameLinkDto extends PickType(ProductGameLinkInputDto, ['role'] as const) {}
