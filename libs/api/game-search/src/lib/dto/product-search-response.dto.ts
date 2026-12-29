import type { GameType, ProductGameRole, ProductKind } from '@bge/database';
import type { WsPlatformData } from './search-outbound.dto';

/**
 * A game a found product belongs to (#1574). A product on this server
 * names its games by `gameId`, and a DataGateway's by the game's `externalId`
 * there.
 */
export interface ProductSearchGameLink {
  externalId?: string;
  gameId?: string;
  role: ProductGameRole;
  title?: string;
}

/** A found product, on this server or at a DataGateway (#1574). */
export interface ProductSearchResult {
  averageRating?: number;

  /** Marks the row as a product, so a client can tell it from a game row. */
  entity: 'product';

  /** The product's id at the list it came from: a product's own id when it is on this server. */
  externalId: string;

  games: ProductSearchGameLink[];

  /** What the product is for, or null when it isn't classified. */
  gameType: GameType | null;

  /** Whether the product is on this server, as one the reader may see. */
  inSystem: boolean;

  kind: ProductKind;
  platform?: WsPlatformData;

  /** The product's id on this server, when {@link inSystem}. */
  productId?: string;

  sourceUrl?: string;
  subtitle?: string;

  /** Markdown, as a game result's. A product on this server has none. */
  summary?: string;

  /** The product's thumbnail. No DataGateway sends alt text for it, so the title labels it (#880). */
  thumbnailUrl?: string;

  title: string;
  yearPublished?: number;
}
