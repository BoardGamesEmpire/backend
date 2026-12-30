import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { Body, Controller, Delete, Get, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { Http } from '@status/codes';
import {
  CreateProductDto,
  ProductResponseDto,
  ProductWriteResponseDto,
  SetProductGameLinkDto,
  UpdateProductDto,
} from './dto';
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

  @ApiOperation({
    summary: 'Create a product',
    description:
      'A product of your own, Private and on Tabletop unless you say otherwise. `games` links it to games you can ' +
      'read. `clientRequestId` is required: a repeat with the same key answers the product the key made. See #1577.',
  })
  @ApiCreatedResponse({ type: ProductWriteResponseDto })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'A field failed validation, such as a missing `clientRequestId` (no code); the description is too long ' +
      '(PRODUCT_DESCRIPTION_TOO_LONG); a Plays link with no platform (PRODUCT_PLATFORM_REQUIRED); or two links to ' +
      'one game (PRODUCT_GAME_LINKED_TWICE)',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.NotFound,
    description:
      'No game you can read has a linked id (PRODUCT_GAME_NOT_FOUND), or no platform has `platformId` ' +
      '(PRODUCT_PLATFORM_NOT_FOUND)',
  })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.Product))
  @Post()
  async createProduct(@Body() dto: CreateProductDto): Promise<ProductWriteResponseDto> {
    return { product: await this.products.create(dto), message: t('success.product.created') };
  }

  @ApiOperation({
    summary: 'Edit a product',
    description:
      'Changes the fields sent; `null` clears a nullable one. A new reach or kind is written to its versions. ' +
      'Links to games have routes of their own. See #1577.',
  })
  @ApiParam({ name: 'id', type: String })
  @ApiOkResponse({ type: ProductWriteResponseDto })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'An empty body or a field that failed validation (no code); a new description that is too long ' +
      '(PRODUCT_DESCRIPTION_TOO_LONG); clearing the platform while a Plays link stands ' +
      '(PRODUCT_PLATFORM_REQUIRED); a new kind, platform, game type or reach on a version ' +
      '(PRODUCT_VERSION_FOLLOWS_PARENT); or a reach other than Public on an imported product ' +
      '(PRODUCT_SERVER_OWNED_STAYS_PUBLIC)',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.NotFound,
    description:
      'No live product has that id (PRODUCT_NOT_FOUND), or no platform has `platformId` ' +
      '(PRODUCT_PLATFORM_NOT_FOUND)',
  })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.Product))
  @Patch(':id')
  async updateProduct(@Param('id') id: string, @Body() dto: UpdateProductDto): Promise<ProductWriteResponseDto> {
    return { product: await this.products.update(id, dto), message: t('success.product.updated') };
  }

  @ApiOperation({
    summary: 'Delete a product',
    description:
      'Deletes a product with its versions, or one version alone. Entries, copies and list entries that name it ' +
      'are kept: their owners still see what it was, and nobody else does. See #1577.',
  })
  @ApiParam({ name: 'id', type: String })
  @ApiOkResponse({ type: ProductWriteResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: 'No live product has that id (PRODUCT_NOT_FOUND)' })
  @CheckPolicies((ability) => ability.can(Action.delete, ResourceType.Product))
  @Delete(':id')
  async deleteProduct(@Param('id') id: string): Promise<ProductWriteResponseDto> {
    return { product: await this.products.delete(id), message: t('success.product.deleted') };
  }

  @ApiOperation({
    summary: 'Link a product to a game',
    description:
      'Adds the link, or changes the role of the one the product has. A new link needs a game you can read. A link ' +
      'that stands can be changed also once you can no longer read its game. A deleted game is the exception: ' +
      'changing its link’s role answers 404 (PRODUCT_GAME_NOT_FOUND), and the link can only be removed. See #1577.',
  })
  @ApiParam({ name: 'id', type: String })
  @ApiParam({ name: 'gameId', type: String })
  @ApiOkResponse({ type: ProductWriteResponseDto })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'A field failed validation (no code); a Plays link on a product with no platform ' +
      '(PRODUCT_PLATFORM_REQUIRED); or a version, which has no links of its own (PRODUCT_VERSION_HAS_NO_LINKS)',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.NotFound,
    description:
      'No live product has that id (PRODUCT_NOT_FOUND), or no game you can link has that id ' +
      '(PRODUCT_GAME_NOT_FOUND)',
  })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.Product))
  @Put(':id/games/:gameId')
  async setGameLink(
    @Param('id') id: string,
    @Param('gameId') gameId: string,
    @Body() dto: SetProductGameLinkDto,
  ): Promise<ProductWriteResponseDto> {
    return {
      product: await this.products.setGameLink(id, gameId, dto.role),
      message: t('success.product.updated'),
    };
  }

  @ApiOperation({
    summary: 'Unlink a product from a game',
    description:
      'Removes the link, also once you can no longer read its game. If the product’s DataGateway names the game, the ' +
      'next import of either adds the link again; a changed role is kept. See #1577 and #1576.',
  })
  @ApiParam({ name: 'id', type: String })
  @ApiParam({ name: 'gameId', type: String })
  @ApiOkResponse({ type: ProductWriteResponseDto })
  @ApiResponse({
    status: Http.BadRequest,
    description: 'A version, which has no links of its own (PRODUCT_VERSION_HAS_NO_LINKS)',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.NotFound,
    description:
      'No live product has that id (PRODUCT_NOT_FOUND), or the product has no link to that game ' +
      '(PRODUCT_GAME_NOT_FOUND)',
  })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.Product))
  @Delete(':id/games/:gameId')
  async removeGameLink(@Param('id') id: string, @Param('gameId') gameId: string): Promise<ProductWriteResponseDto> {
    return { product: await this.products.removeGameLink(id, gameId), message: t('success.product.updated') };
  }
}
