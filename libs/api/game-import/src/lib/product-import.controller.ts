import { GatewayCoordinatorClientService } from '@bge/coordinator';
import { Action, ResourceType } from '@bge/database';
import { CodedHttpException, searchLanguageTag, t } from '@bge/i18n';
import { AbilityService, CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { Body, Controller, Logger, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { map, tap } from 'rxjs/operators';
import {
  MAX_IMPORT_PRODUCTS,
  ProductImportStartDto,
  ProductImportStartResponseDto,
} from './dto/product-import-start.dto';

/**
 * Starting a product import (#1576). Its batch is an import batch like a game
 * import's, read through `GET /games/import` and its live topic.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('products/import')
@UseGuards(PoliciesGuard)
@Controller('products/import')
export class ProductImportController {
  private readonly logger = new Logger(ProductImportController.name);

  constructor(
    private readonly coordinator: GatewayCoordinatorClientService,
    private readonly abilityService: AbilityService,
  ) {}

  @ApiOperation({
    summary: 'Import products from one or more DataGateways',
    description:
      'Starts one import batch for all the products asked for and returns the batch id and a job id per product ' +
      'immediately. The fetch and the storing happen asynchronously in worker processes. Each product is stored ' +
      'with its versions and linked to the games it names, and the games the game catalog lacks are imported in ' +
      'the same batch. Poll GET /games/import/{batchId} to observe progress.',
  })
  @ApiResponse({
    status: Http.Created,
    type: ProductImportStartResponseDto,
    description: 'Import started, or already started by the same request',
  })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'Invalid request, too many products: IMPORT_TOO_MANY_PRODUCTS, or a `searchLanguage` that is no language ' +
      'tag: SEARCH_LANGUAGE_INVALID',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.Conflict,
    description: 'The correlationId started an import of something else: IMPORT_CORRELATION_ID_REUSED',
  })
  // An import adds games too, so it takes both (#1576).
  @CheckPolicies(
    (ability) => ability.can(Action.create, ResourceType.Product),
    (ability) => ability.can(Action.create, ResourceType.Game),
  )
  @Post()
  startImport(@Body() dto: ProductImportStartDto) {
    const userId = this.abilityService.getActingUserId();
    const requested = dto.products.length;

    // Counted before a product listed twice is merged, so a client can work
    // the number out from what it sends.
    if (requested > MAX_IMPORT_PRODUCTS) {
      throw new CodedHttpException(
        Http.BadRequest,
        'IMPORT_TOO_MANY_PRODUCTS',
        t('errors.product_import.too_many_products', { max: MAX_IMPORT_PRODUCTS, requested }),
        { fields: { max: MAX_IMPORT_PRODUCTS, requested } },
      );
    }

    // Never the importer's preferred language in place of none: everyone on
    // the server reads what an import stores (#39).
    const searchLanguage = searchLanguageTag(dto.searchLanguage);

    this.logger.log(`REST product import: user=${userId} products=${requested}`);

    return this.coordinator
      .startProductImport({
        correlationId: dto.correlationId,
        products: dto.products.map(({ gatewayId, externalId }) => ({ gatewayId, externalId })),
        searchLanguage,
        userId,
      })
      .pipe(
        map((result) => {
          // The one reason the coordinator gives: the id started an import of
          // something else (#900).
          if (result.refusalReason) {
            throw new CodedHttpException(
              Http.Conflict,
              'IMPORT_CORRELATION_ID_REUSED',
              t('errors.product_import.correlation_id_reused'),
            );
          }

          return {
            message: t('success.product_import.enqueued'),
            batchId: result.batchId,
            correlationId: result.correlationId,
            jobs: result.jobs ?? [],
          };
        }),
        tap((result) => this.logger.log(`Product import enqueued: batchId=${result.batchId}`)),
      );
  }
}
