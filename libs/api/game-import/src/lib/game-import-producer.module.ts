import { GatewayCoordinatorClientModule } from '@bge/coordinator';
import { DatabaseModule } from '@bge/database';
import { Module } from '@nestjs/common';
import { GameImportController } from './game-import.controller';
import { ImportBatchLiveTopic } from './live/import-batch.live-topic';
import { ProductImportController } from './product-import.controller';
import { GameImportStatusService } from './services/import-status.service';

/**
 * API-side module for the game-import domain. Owns the HTTP controllers
 * that translate game and product (#1576) imports into coordinator RPC calls, the
 * status read side that resolves a batchId against the Job table, and the
 * `import:<batchId>` live topic type the api's live namespace discovers (#1541).
 */
@Module({
  imports: [DatabaseModule, GatewayCoordinatorClientModule],
  controllers: [GameImportController, ProductImportController],
  providers: [GameImportStatusService, ImportBatchLiveTopic],
})
export class GameImportProducerModule {}
