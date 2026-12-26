import { DatabaseModule } from '@bge/database';
import { QuotaModule } from '@bge/quota';
import { Module } from '@nestjs/common';
import { CollectionCopyController } from './collection-copy.controller';
import { CollectionCopyService } from './collection-copy.service';
import { CollectionRatingController } from './collection-rating.controller';
import { CollectionRatingService } from './collection-rating.service';
import { CollectionWriteService } from './collection-write.service';
import { GameCollectionController } from './game-collection.controller';
import { GameCollectionService } from './game-collection.service';
import { UserGameCollectionsController } from './user-game-collections.controller';

@Module({
  // QuotaModule supplies QuotaService to the writes that add an entry or bring
  // one back, which gate `collection_entry_count` in their transaction (#1933).
  imports: [DatabaseModule, QuotaModule],
  controllers: [
    GameCollectionController,
    UserGameCollectionsController,
    CollectionCopyController,
    CollectionRatingController,
  ],
  providers: [CollectionCopyService, CollectionRatingService, CollectionWriteService, GameCollectionService],
  exports: [GameCollectionService],
})
export class GameCollectionModule {}
