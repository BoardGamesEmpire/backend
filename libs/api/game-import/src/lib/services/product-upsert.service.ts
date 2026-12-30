import { convertToMarkdown } from '@bge/content-format';
import type { ContentFormat } from '@bge/database';
import { DatabaseService, ProductKind, retryOnConflict } from '@bge/database';
import { toStoredGameType, toStoredProductGameRole, toStoredProductKind } from '@bge/gateway-registry';
import type { ImportedGameLink, ImportedProduct, ImportedProductResult, ImportedProductVersion } from '@bge/product';
import { importProduct } from '@bge/product';
import { ServiceAccountService } from '@bge/services';
import type {
  LanguageData,
  PersonData,
  ProductData,
  ProductGameLinkData,
  ProductVersionData,
  PublisherData,
} from '@boardgamesempire/proto-gateway';
import { Injectable, Logger } from '@nestjs/common';
import { PRODUCT_TRANSACTION_TIMEOUT_MS } from '../constants/product-transaction.constants';
import { PersonUpsertService } from './person.service';
import { PlatformUpsertService } from './platform.service';

/** Resolves a DataGateway's publisher, once for one import. */
type ResolvePublisher = (publisher: PublisherData) => Promise<string>;

/**
 * Turns a fetched product into what the server stores and stores it (#1576):
 * its descriptions converted to sanitized Markdown, and its platform, languages
 * and people resolved as a game's are. `importProduct` does the writing.
 */
@Injectable()
export class ProductUpsertService {
  private readonly logger = new Logger(ProductUpsertService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly persons: PersonUpsertService,
    private readonly platform: PlatformUpsertService,
    private readonly serviceAccount: ServiceAccountService,
  ) {}

  /**
   * Imports a product from `gatewayId`, whose free text arrives in
   * `contentFormat`, null when the DataGateway declared none. The whole run,
   * resolving included, is run once more on a unique violation or a deadlock,
   * since two imports of one new product meet at its write.
   */
  async upsert(
    fetched: ProductData,
    gatewayId: string,
    contentFormat: ContentFormat | null,
  ): Promise<ImportedProductResult> {
    // An imported product is the server's, as an imported game is (#1576).
    const owner = await this.serviceAccount.resolveOrEnsure();

    const result = await retryOnConflict(async () => {
      const input = await this.toImportedProduct(fetched, gatewayId, contentFormat, owner.id);

      return this.db.$transaction((tx) => importProduct(tx, input), { timeout: PRODUCT_TRANSACTION_TIMEOUT_MS });
    });

    if (result.skippedVersionIds.length > 0) {
      this.logger.warn(
        `Skipped versions of productId=${result.productId} that name another product at DataGateway ` +
          `${gatewayId}: ${result.skippedVersionIds.join(', ')}`,
      );
    }

    return result;
  }

  /**
   * One lookup after another: two resolving one new name at once would have one
   * of them refused. An empty list may be left out of a gRPC message.
   */
  private async toImportedProduct(
    fetched: ProductData,
    gatewayId: string,
    contentFormat: ContentFormat | null,
    ownerId: string,
  ): Promise<ImportedProduct> {
    const publisherIdByKey = new Map<string, string>();
    const resolvePublisher: ResolvePublisher = async (publisher) => {
      const key = JSON.stringify([publisher.externalId, publisher.name]);
      const id = publisherIdByKey.get(key) ?? (await this.persons.upsertPublisher(publisher, gatewayId));
      publisherIdByKey.set(key, id);

      return id;
    };

    const platformId = fetched.platform ? await this.platform.resolvePlatform(fetched.platform, gatewayId) : null;
    const designerIds = await this.resolvePeople(fetched.designers, (person) =>
      this.persons.upsertDesigner(person, gatewayId),
    );
    const artistIds = await this.resolvePeople(fetched.artists, (person) =>
      this.persons.upsertArtist(person, gatewayId),
    );
    const publisherIds = await this.resolvePeople(fetched.publishers, resolvePublisher);
    const versions: ImportedProductVersion[] = [];
    for (const version of fetched.versions ?? []) {
      versions.push(await this.toImportedVersion(version, gatewayId, contentFormat, resolvePublisher));
    }

    return {
      artistIds,
      averageRating: fetched.averageRating,
      bayesRating: fetched.bayesRating,
      description: convertToMarkdown(fetched.description, contentFormat),
      designerIds,
      externalId: fetched.externalId,
      gameLinks: importedGameLinks(fetched.gameLinks),
      gameType: toStoredGameType(fetched.gameType) ?? null,
      gatewayId,
      image: fetched.imageUrl,
      kind: toStoredProductKind(fetched.kind) ?? ProductKind.Other,
      ownerId,
      platformId,
      publisherIds,
      publishYear: fetched.yearPublished,
      ratingsCount: fetched.ratingsCount,
      sourceUrl: fetched.sourceUrl,
      subtitle: fetched.subtitle,
      thumbnail: fetched.thumbnailUrl,
      title: fetched.title,
      versions,
    };
  }

  private async toImportedVersion(
    version: ProductVersionData,
    gatewayId: string,
    contentFormat: ContentFormat | null,
    resolvePublisher: ResolvePublisher,
  ): Promise<ImportedProductVersion> {
    return {
      description: convertToMarkdown(version.description, contentFormat),
      externalId: version.externalId,
      format: version.format,
      image: version.imageUrl,
      isbn10: version.isbn10,
      isbn13: version.isbn13,
      languageTagIds: await this.resolveLanguages(version.languages, gatewayId),
      pageCount: version.pageCount,
      productCode: version.productCode,
      publisherIds: await this.resolvePeople(version.publishers, resolvePublisher),
      publishYear: version.yearPublished,
      sourceUrl: version.sourceUrl,
      subtitle: version.subtitle,
      thumbnail: version.thumbnailUrl,
      title: version.title,
    };
  }

  private async resolvePeople<T extends PersonData | PublisherData>(
    people: readonly T[] | undefined,
    resolve: (person: T) => Promise<string>,
  ): Promise<string[]> {
    const ids = new Set<string>();
    for (const person of people ?? []) {
      ids.add(await resolve(person));
    }

    return [...ids];
  }

  /** A language whose link isn't resolved is left out, and a re-import adds it. */
  private async resolveLanguages(languages: readonly LanguageData[] | undefined, gatewayId: string): Promise<string[]> {
    const ids = new Set<string>();
    for (const language of languages ?? []) {
      const id = await this.platform.resolveLanguageTag(language, gatewayId);
      if (id !== null) {
        ids.add(id);
      }
    }

    return [...ids];
  }
}

/**
 * The games a fetched product links to, each once (#1576). A role this server
 * doesn't know drops its link, and a game named twice keeps its first one.
 */
export function importedGameLinks(links: readonly ProductGameLinkData[] | undefined): ImportedGameLink[] {
  const byGame = new Map<string, ImportedGameLink>();
  for (const { gameExternalId, role } of links ?? []) {
    const stored = toStoredProductGameRole(role);
    if (stored !== undefined && !byGame.has(gameExternalId)) {
      byGame.set(gameExternalId, { externalId: gameExternalId, role: stored });
    }
  }

  return [...byGame.values()];
}
