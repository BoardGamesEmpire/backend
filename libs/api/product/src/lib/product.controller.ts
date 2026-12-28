import { Action, ResourceType } from '@bge/database';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { Http } from '@status/codes';
import { ProductResponseDto } from './dto';
import { ProductService } from './product.service';

/** Products: what a user can own that is neither a game nor an edition of one (#1571). */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('products')
@UseGuards(PoliciesGuard)
@Controller('products')
export class ProductController {
  constructor(private readonly products: ProductService) {}

  @ApiOperation({
    summary: 'Get a product',
    description:
      'A product the actor may read, with its `games`, the links to the games it belongs to, and its `versions`. ' +
      'A linked game the actor can’t read is left out. A version’s `platform`, `gameType` and `games` are its ' +
      'main product’s, and its `versions` list is empty. A deleted product, or a version of one, is not found ' +
      '(code PRODUCT_NOT_FOUND). See #1571.',
  })
  @ApiParam({ name: 'id', type: String })
  @ApiOkResponse({ type: ProductResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: 'No live product has that id (code PRODUCT_NOT_FOUND)' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Product))
  @Get(':id')
  async getProduct(@Param('id') id: string): Promise<ProductResponseDto> {
    return { product: await this.products.getProduct(id) };
  }
}
