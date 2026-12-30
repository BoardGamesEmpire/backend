import type { DatabaseService } from '@bge/database';
import { AuthType, ContentFormat } from '@bge/database';
import {
  PersonUpsertService,
  PlatformUpsertService,
  ProductUpsertService,
  ReleaseGraphResolver,
} from '@bge/game-import';
import { LanguageLinkService } from '@bge/language';
import { ServiceAccountService } from '@bge/services';
import { VocabularyLinkService } from '@bge/vocabulary';
import * as proto from '@boardgamesempire/proto-gateway';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * Two imports of one new product at the same moment, against Postgres (#1576).
 *
 * Each resolves the product's people before its write, so the two meet at every
 * new one, and again at the product itself. Both must succeed.
 */
describe('two imports of one new product at once (#1576)', () => {
  const ROUNDS = 10;

  let db: TestDatabase;
  let products: ProductUpsertService;
  let gatewayId: string;

  beforeAll(() => {
    db = createTestDatabase();
    const client = db.client as unknown as DatabaseService;
    const platforms = new PlatformUpsertService(
      client,
      new LanguageLinkService(client),
      new ReleaseGraphResolver(),
      new VocabularyLinkService(client),
    );
    products = new ProductUpsertService(
      client,
      new PersonUpsertService(client),
      platforms,
      new ServiceAccountService(client),
    );
  });

  beforeEach(async () => {
    // Every server has it by the time anyone imports.
    await new ServiceAccountService(db.client as unknown as DatabaseService).ensure();
    ({ id: gatewayId } = await db.client.dataGateway.create({
      data: {
        name: 'gateway-1',
        enabled: false,
        connectionUrl: 'localhost',
        connectionPort: 50099,
        authType: AuthType.None,
      },
      select: { id: true },
    }));
  });

  afterAll(async () => {
    await db.close();
  });

  const people = (kind: string, round: number) =>
    ['a', 'b', 'c'].map((letter) => ({
      externalId: `${kind}-${round}-${letter}`,
      name: `${kind} ${round} ${letter}`,
    }));

  /** A product as a DataGateway sends one over gRPC, which leaves empty lists out. */
  const book = (round: number) =>
    ({
      externalId: `thing:${round}`,
      title: `e2e handbook ${round}`,
      kind: proto.ProductKind.PRODUCT_KIND_BOOK,
      gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
      // The seeded platform and a seeded language: a new one of either would
      // outlive this test, since no sweep empties those tables.
      platform: {
        externalId: 'tabletop',
        name: 'Tabletop',
        platformType: proto.PlatformType.PLATFORM_TYPE_TABLETOP,
      },
      designers: people('designer', round),
      artists: people('artist', round),
      publishers: people('publisher', round),
      versions: [{ externalId: `version-${round}`, title: 'First printing', languages: [{ ietfTag: 'en' }] }],
    }) as unknown as proto.ProductData;

  it('stores one product with one of each person, and both imports succeed', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const [first, second] = await Promise.all([
        products.upsert(book(round), gatewayId, ContentFormat.PlainText),
        products.upsert(book(round), gatewayId, ContentFormat.PlainText),
      ]);

      expect(second.productId).toBe(first.productId);
      expect(await db.client.product.count({ where: { title: `e2e handbook ${round}` } })).toBe(1);
      const stored = await db.client.product.findUniqueOrThrow({
        where: { id: first.productId },
        select: { _count: { select: { artists: true, designers: true, publishers: true } } },
      });
      expect(stored._count).toEqual({ artists: 3, designers: 3, publishers: 3 });
      expect(await db.client.artist.count({ where: { name: { startsWith: `artist ${round} ` } } })).toBe(3);
    }
  });
});
