import { JobStatus } from '@bge/database';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ImportBatchStatus, ImportEntity, ImportJobOrigin } from '../interfaces/import-job.interface';
import { ImportErrorCode } from '../utils/sanitize-import-error';

export class ImportPlatformGameDto {
  @ApiProperty({ description: 'Platform the game was linked to' })
  platformId!: string;

  @ApiProperty({
    description: 'PlatformGame id — the key collections (and other platform-scoped features) reference',
  })
  platformGameId!: string;
}

export class ImportJobStatusDto {
  @ApiProperty({
    description:
      "The job's id. For a requested game or product, the jobId POST /games/import or /products/import answered",
  })
  jobId!: string;

  @ApiProperty({
    enum: ImportEntity,
    enumName: 'ImportEntity',
    description:
      'What the job imports, a game or a product. A product job has productId and productTitle, and no gameId, ' +
      'gameTitle or platformGames.',
  })
  entity!: ImportEntity;

  @ApiProperty({
    enum: JobStatus,
    description: 'Current job state. Pending and Running are in-flight; Completed, Failed, and Cancelled are terminal.',
  })
  status!: JobStatus;

  @ApiProperty({
    enum: ImportJobOrigin,
    enumName: 'ImportJobOrigin',
    description:
      'Why the job is in the batch: Requested is a game or product the import asked for, ChosenExpansion is ' +
      'an expansion chosen with a game, AddedBaseGame is a base game the server added because a game in the ' +
      'batch needed it, and AddedLinkedGame is a game the server added because a product in the batch is ' +
      'linked to it. It says nothing about whether the game is an expansion; see the game itself.',
  })
  origin!: ImportJobOrigin;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'Job id of the job that brought this one into the batch: the requested game for a chosen expansion, ' +
      'the game that needed an added base game, or the product linked to an added game. Null for a requested ' +
      'game or product. A game has one job per batch, so an expansion two requested games share is under ' +
      'whichever of them added it first.',
  })
  parentJobId?: string | null;

  @ApiPropertyOptional({
    type: [String],
    description:
      'External ids of the expansions chosen with the requested game. Present on its job only. Their jobs ' +
      'are added once the requested game persists, so before then (or if it fails) they have no job entry ' +
      'yet — render these as pending or skipped nodes off the requested game. One that another requested ' +
      'game shares, or that the import also asked for, has its job elsewhere in the batch: match it by ' +
      "externalId and this job's gatewayId, since two DataGateways can use the same external id.",
  })
  requestedExpansions?: string[];

  @ApiProperty({ description: 'External id of the game or product at its DataGateway' })
  externalId!: string;

  @ApiProperty({
    description:
      'Id of the DataGateway the job imports from. Together with entity and externalId it names one job of the batch',
  })
  gatewayId!: string;

  @ApiPropertyOptional({ description: 'Persisted Game id — present once the job completes' })
  gameId?: string;

  @ApiPropertyOptional({ description: 'Game title — present once the job completes' })
  gameTitle?: string;

  @ApiPropertyOptional({ description: 'Persisted Product id — present once a product job completes' })
  productId?: string;

  @ApiPropertyOptional({ description: 'Product title — present once a product job completes' })
  productTitle?: string;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Thumbnail URL — present once the job completes' })
  thumbnail?: string | null;

  @ApiPropertyOptional({
    type: [ImportPlatformGameDto],
    description: 'PlatformGame ids created/resolved by the import — present once the job completes',
  })
  platformGames?: ImportPlatformGameDto[];

  @ApiPropertyOptional({
    enum: ImportErrorCode,
    description: 'Stable failure classification — present when status is Failed',
  })
  errorCode?: ImportErrorCode;

  @ApiPropertyOptional({
    type: String,
    description:
      'Sanitized, static failure message — present when status is Failed. This endpoint is not owner-scoped, ' +
      'so it never returns the raw internal error text (see errorCode for machine-readable detail). Localized ' +
      'per request from errorCode; the wire value is always a string.',
  })
  // Wire contract is a plain string; toJobDto assigns an I18nMessage marker that
  // I18nResponseInterceptor renders to a localized string before serialization.
  error?: string;

  @ApiPropertyOptional({ type: Date, nullable: true })
  startedAt?: Date | null;

  @ApiPropertyOptional({ type: Date, nullable: true })
  completedAt?: Date | null;
}

export class ImportBatchStatusResponseDto {
  @ApiProperty({ description: 'Batch id returned by POST /games/import or POST /products/import' })
  batchId!: string;

  @ApiProperty({ description: 'Correlation id supplied when the import was started' })
  correlationId!: string;

  @ApiProperty({
    enum: ImportBatchStatus,
    description:
      'Rollup of the jobs listed in this response. An API key that may read only some of the batch’s jobs ' +
      'gets the rollup of those, which can differ from the whole batch’s. ' +
      'Terminal states: Completed, PartiallyCompleted, Failed, Cancelled. ' +
      'Pending/Running have no server-side timeout — clients should apply their own polling deadline.',
  })
  status!: ImportBatchStatus;

  @ApiProperty({
    type: [ImportJobStatusDto],
    description: 'Requested games and products first, then the games their jobs added',
  })
  jobs!: ImportJobStatusDto[];
}
