import { AuditContextModule } from '@bge/actor-context';
import { GatewayCoordinatorClientModule } from '@bge/coordinator';
import { DatabaseModule } from '@bge/database';
import { GameModule } from '@bge/game';
import { I18nConfigModule } from '@bge/i18n';
import { Module } from '@nestjs/common';
import { GameSearchController } from './game-search.controller';
import { GameSearchService } from './game-search.service';
import { LocalProductSearchService } from './local-product-search.service';
import { ProductSearchController } from './product-search.controller';
import { ProductSearchService } from './product-search.service';

@Module({
  imports: [AuditContextModule, DatabaseModule, GatewayCoordinatorClientModule, GameModule, I18nConfigModule],
  controllers: [GameSearchController, ProductSearchController],
  providers: [GameSearchService, LocalProductSearchService, ProductSearchService],
  exports: [GameSearchService],
})
export class GameSearchModule {}
