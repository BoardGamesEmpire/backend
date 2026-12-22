import { GatewayCoordinatorClientService } from '@bge/coordinator';
import { Action, ResourceType } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { AbilityService, CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { DefaultPaginationQueryDto, paginated, PaginatedResponseDto } from '@bge/shared';
import { Body, Controller, Get, Logger, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map, tap } from 'rxjs/operators';
import { ImportStartDto } from './dto/import-start.dto';
import { ImportBatchStatusResponseDto } from './dto/import-status.dto';
import { GameImportStatusService } from './services/import-status.service';

// The pipe's own message names a format; the refusal carries a code and plain
// copy a client can announce instead (#1606). A function rather than a
// module constant: ESLint's no-useless-assignment cannot see a use inside a
// parameter decorator, and reports the constant as never read.
function batchIdPipe(): ParseUUIDPipe {
  return new ParseUUIDPipe({
    exceptionFactory: () =>
      new CodedHttpException(Http.BadRequest, 'IMPORT_BATCH_ID_INVALID', t('errors.game_import.batch_id_invalid')),
  });
}

const PaginatedBatchesResponse = PaginatedResponseDto(ImportBatchStatusResponseDto, 'batches');

@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('games/import')
// Must stay out of the response cache: both reads report job progress, which
// the workers advance with no write from the caller, and `GET :batchId` is the
// route a client polls — a cached body would report one stage for the whole
// TTL (#528).
@UseGuards(PoliciesGuard)
@Controller('games/import')
export class GameImportController {
  private readonly logger = new Logger(GameImportController.name);

  constructor(
    private readonly coordinator: GatewayCoordinatorClientService,
    private readonly importStatus: GameImportStatusService,
    private readonly abilityService: AbilityService,
  ) {}

  @ApiOperation({
    summary: 'Trigger a game import from an external gateway',
    description:
      'Enqueues an import flow via the coordinator and returns batch/job IDs ' +
      'immediately. The actual fetch and persistence happen asynchronously in ' +
      'worker processes. Poll GET /games/import/{batchId} to observe progress ' +
      'and, on completion, obtain the persisted gameId and platformGameIds.',
  })
  @ApiResponse({ status: Http.Created, description: 'Import enqueued successfully' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.Game))
  @Post()
  startImport(@Body() dto: ImportStartDto) {
    const userId = this.abilityService.getActingUserId();
    this.logger.log(`REST import: user=${userId} gateway=${dto.gatewayId} externalId=${dto.externalId}`);

    return this.coordinator
      .startGameImport({
        correlationId: dto.correlationId,
        gatewayId: dto.gatewayId,
        externalId: dto.externalId,
        expansionExternalIds: dto.expansionExternalIds ?? [],
        locale: dto.locale,
        userId,
      })
      .pipe(
        tap((result) => this.logger.log(`Import enqueued: batchId=${result.batchId} baseJobId=${result.baseJobId}`)),
        map((result) => ({
          message: t('success.game_import.enqueued'),
          batchId: result.batchId,
          baseJobId: result.baseJobId,
          expansionJobIds: result.expansionJobIds,
          correlationId: result.correlationId,
        })),
      );
  }

  @ApiOperation({
    summary: 'List your import batches',
    description:
      'Returns the import batches started by the authenticated user, most ' +
      'recently started first, each with per-job states and the derived ' +
      'rollup. An API key sees only the batches, and the jobs, its scope ' +
      'admits. Use ' +
      'this to recover batch/job ids no longer held client-side (page ' +
      'refresh, reinstall) — they are otherwise only returned when the ' +
      'import is started. Paginated: `?page=` (1-based) and `?limit=`, with a ' +
      '`pagination` envelope carrying `total`, `totalPages` and `hasMore`; ' +
      '`total` counts the caller’s batches, not their jobs. See #230.',
  })
  @ApiResponse({ status: Http.Ok, type: PaginatedBatchesResponse })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Job))
  @Get()
  listImports(@Query() pagination: DefaultPaginationQueryDto) {
    return from(this.importStatus.listBatchesForUser(pagination)).pipe(
      map((page) => paginated('batches', page, pagination, ResourceType.Job)),
    );
  }

  @ApiOperation({
    summary: 'Poll the status of an async game import',
    description:
      'Returns the per-job states of an import batch plus a derived batch ' +
      'rollup. An API key sees only the jobs its scope admits, and the rollup ' +
      'covers just those. Once a job reaches Completed its entry carries the persisted ' +
      'gameId and the platformGameIds that collections key on. Pending/Running ' +
      'have no server-side timeout; clients should apply their own polling deadline.',
  })
  @ApiParam({ name: 'batchId', type: String, format: 'uuid', description: 'batchId returned by POST /games/import' })
  @ApiResponse({ status: Http.Ok, type: ImportBatchStatusResponseDto })
  @ApiResponse({ status: Http.BadRequest, description: 'Malformed batchId (not a UUID): IMPORT_BATCH_ID_INVALID' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: 'Unknown batchId, or none of its jobs is readable by the actor' })
  // Deliberately NOT owner-scoped: imported games are public content, so any
  // authenticated reader may poll any batch by id (mirrors the public
  // ImportActivity feed; batch ids are unguessable UUIDs). The user-scoped
  // view is the list route above.
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Job))
  @Get(':batchId')
  getImportStatus(@Param('batchId', batchIdPipe()) batchId: string) {
    return from(this.importStatus.getBatchStatus(batchId));
  }
}
