import { DatabaseModule } from '@bge/database';
import { Module } from '@nestjs/common';
import { LanguageLinkReviewService } from './language-link-review.service';
import { LanguageLinkService } from './language-link.service';
import { SearchLanguageService } from './search-language.service';

/**
 * Controller-free module exposing LanguageLinkService — importable by gRPC
 * worker apps (coordinator, import workers) without mounting the language
 * HTTP endpoints. The review service is here for the DataGateway routes that
 * review a DataGateway's links (#715), and the search language service for the
 * calls that send a DataGateway a language (#39).
 */
@Module({
  imports: [DatabaseModule],
  providers: [LanguageLinkService, LanguageLinkReviewService, SearchLanguageService],
  exports: [LanguageLinkService, LanguageLinkReviewService, SearchLanguageService],
})
export class LanguageLinkModule {}
