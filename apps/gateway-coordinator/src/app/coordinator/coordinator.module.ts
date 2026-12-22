import { AuditContextModule } from '@bge/actor-context';
import { DatabaseModule } from '@bge/database';
import { GameImportBatchModule } from '@bge/game-import';
import { GatewayGameSearchModule } from '@bge/gateway-game-search';
import { Module } from '@nestjs/common';
import { CoordinatorController } from './coordinator.controller';
import { CoordinatorService } from './coordinator.service';
import { GameImportEnqueuerService } from './services/game-import-enqueuer.service';

@Module({
  imports: [
    // AuditContextModule is not global; the enqueuer reads the CLS actor (#650).
    AuditContextModule,
    DatabaseModule,
    // Registers the import queues and flow producer too.
    GameImportBatchModule,
    GatewayGameSearchModule,
  ],
  controllers: [CoordinatorController],
  providers: [CoordinatorService, GameImportEnqueuerService],
})
export class CoordinatorModule {}
