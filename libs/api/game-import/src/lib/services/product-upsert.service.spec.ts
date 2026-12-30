import { ContentFormat, GameType, Prisma, ProductGameRole, ProductKind } from '@bge/database';
import { importProduct } from '@bge/product';
import { ServiceAccountService } from '@bge/services';
import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import type { ProductData } from '@boardgamesempire/proto-gateway';
import * as proto from '@boardgamesempire/proto-gateway';
import { Logger } from '@nestjs/common';
import { PRODUCT_TRANSACTION_TIMEOUT_MS } from '../constants/product-transaction.constants';
import { PersonUpsertService } from './person.service';
import { PlatformUpsertService } from './platform.service';
import { importedGameLinks, ProductUpsertService } from './product-upsert.service';

jest.mock('@bge/product', () => ({ importProduct: jest.fn() }));

const importMock = importProduct as jest.MockedFunction<typeof importProduct>;

const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
const deadlock = () =>
  new Prisma.PrismaClientKnownRequestError('write conflict or a deadlock', { code: 'P2034', clientVersion: 'test' });

describe('ProductUpsertService (#1576)', () => {
  let service: ProductUpsertService;
  let db: MockDatabaseService;
  let platform: { resolveLanguageTag: jest.Mock; resolvePlatform: jest.Mock };
  let persons: { upsertArtist: jest.Mock; upsertDesigner: jest.Mock; upsertPublisher: jest.Mock };

  const result = { productId: 'product-1', created: true, restored: false, skippedVersionIds: [] };

  const fetched = (overrides: Partial<ProductData> = {}): ProductData =>
    ({
      externalId: 'thing:1',
      title: 'Player Handbook',
      kind: proto.ProductKind.PRODUCT_KIND_BOOK,
      gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
      ...overrides,
    }) as ProductData;

  const input = () => importMock.mock.calls[0][1];

  beforeEach(async () => {
    platform = {
      resolvePlatform: jest.fn().mockResolvedValue('platform-tabletop'),
      resolveLanguageTag: jest.fn(async (language: { iso6391?: string }) => `tag-${language.iso6391}`),
    };
    persons = {
      upsertArtist: jest.fn(async ({ name }: { name: string }) => `artist-${name}`),
      upsertDesigner: jest.fn(async ({ name }: { name: string }) => `designer-${name}`),
      upsertPublisher: jest.fn(async ({ name }: { name: string }) => `publisher-${name}`),
    };

    const { module, db: mockDb } = await createTestingModuleWithDb({
      providers: [
        ProductUpsertService,
        { provide: PlatformUpsertService, useValue: platform },
        { provide: PersonUpsertService, useValue: persons },
        { provide: ServiceAccountService, useValue: { resolveOrEnsure: jest.fn().mockResolvedValue({ id: 'svc' }) } },
      ],
    });

    service = module.get(ProductUpsertService);
    db = mockDb;
    db.$transaction.mockImplementation((work: unknown) => (work as (tx: unknown) => Promise<unknown>)(db));
    importMock.mockResolvedValue(result);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('stores what the DataGateway sends as an import, owned by the service account', async () => {
    const answer = await service.upsert(
      fetched({
        subtitle: 'Core rules',
        description: '<p>Roll <b>dice</b></p><script>alert(1)</script>',
        platform: { externalId: 'tabletop', name: 'Tabletop' } as proto.PlatformData,
        yearPublished: 2014,
        thumbnailUrl: 'https://example.test/t.png',
        imageUrl: 'https://example.test/i.png',
        sourceUrl: 'https://example.test/1',
        averageRating: 8,
        bayesRating: 7,
        ratingsCount: 12,
        designers: [{ externalId: 'd1', name: 'Ada' }] as proto.PersonData[],
        artists: [{ externalId: 'a1', name: 'Bo' }] as proto.PersonData[],
        publishers: [{ externalId: 'p1', name: 'Wizards' }] as proto.PublisherData[],
        gameLinks: [{ gameExternalId: 'family:1', role: proto.ProductGameRole.PRODUCT_GAME_ROLE_PLAYS }],
        versions: [
          {
            externalId: 'version:2',
            title: 'Printing',
            description: '<i>first</i>',
            yearPublished: 2015,
            pageCount: 320,
            languages: [{ iso6391: 'en' }],
            publishers: [{ externalId: 'p1', name: 'Wizards' }],
          } as proto.ProductVersionData,
        ],
      }),
      'gw',
      ContentFormat.Html,
    );

    expect(answer).toBe(result);
    expect(input()).toMatchObject({
      gatewayId: 'gw',
      externalId: 'thing:1',
      ownerId: 'svc',
      title: 'Player Handbook',
      subtitle: 'Core rules',
      description: 'Roll **dice**',
      kind: ProductKind.Book,
      gameType: GameType.TabletopRolePlayingGame,
      platformId: 'platform-tabletop',
      publishYear: 2014,
      thumbnail: 'https://example.test/t.png',
      image: 'https://example.test/i.png',
      sourceUrl: 'https://example.test/1',
      averageRating: 8,
      bayesRating: 7,
      ratingsCount: 12,
      designerIds: ['designer-Ada'],
      artistIds: ['artist-Bo'],
      publisherIds: ['publisher-Wizards'],
      gameLinks: [{ externalId: 'family:1', role: ProductGameRole.Plays }],
      versions: [
        {
          externalId: 'version:2',
          title: 'Printing',
          description: '*first*',
          publishYear: 2015,
          pageCount: 320,
          languageTagIds: ['tag-en'],
          publisherIds: ['publisher-Wizards'],
        },
      ],
    });
    // The product and its version name one publisher, resolved once.
    expect(persons.upsertPublisher).toHaveBeenCalledTimes(1);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: PRODUCT_TRANSACTION_TIMEOUT_MS });
  });

  it('drops a link with an unknown role, and keeps the first link of a game named twice', () => {
    const { PRODUCT_GAME_ROLE_ADDS: adds, PRODUCT_GAME_ROLE_PLAYS: plays } = proto.ProductGameRole;

    expect(
      importedGameLinks([
        { gameExternalId: 'family:1', role: adds },
        { gameExternalId: 'family:2', role: proto.ProductGameRole.PRODUCT_GAME_ROLE_UNSPECIFIED },
        { gameExternalId: 'family:1', role: plays },
      ]),
    ).toEqual([{ externalId: 'family:1', role: ProductGameRole.Adds }]);
  });

  it('stores a kind it does not know as Other, and no game type', async () => {
    await service.upsert(
      fetched({ kind: proto.ProductKind.PRODUCT_KIND_UNSPECIFIED, gameType: undefined }),
      'gw',
      null,
    );

    expect(input()).toMatchObject({ kind: ProductKind.Other, gameType: null, gameLinks: [], versions: [] });
  });

  it('imports without a platform while its vocabulary link is pending', async () => {
    platform.resolvePlatform.mockResolvedValue(null);

    await service.upsert(fetched({ platform: { externalId: 'x', name: 'Mystery' } as proto.PlatformData }), 'gw', null);

    expect(input().platformId).toBeNull();
  });

  it('names no platform when the DataGateway named none', async () => {
    await service.upsert(fetched(), 'gw', null);

    expect(input().platformId).toBeNull();
    expect(platform.resolvePlatform).not.toHaveBeenCalled();
  });

  it('leaves out a language whose link is not resolved', async () => {
    platform.resolveLanguageTag.mockResolvedValue(null);

    await service.upsert(
      fetched({
        versions: [{ externalId: 'version:2', title: 'P', languages: [{ name: 'Unknown' }] } as never],
      }),
      'gw',
      null,
    );

    expect(input().versions[0].languageTagIds).toEqual([]);
  });

  it.each([
    ['a unique violation', uniqueViolation],
    ['a deadlock', deadlock],
  ])('runs the import once more after %s', async (_case, failure) => {
    importMock.mockRejectedValueOnce(failure());

    await expect(service.upsert(fetched(), 'gw', null)).resolves.toBe(result);

    expect(importMock).toHaveBeenCalledTimes(2);
  });

  it('fails when the second run fails too', async () => {
    const second = uniqueViolation();
    importMock.mockRejectedValueOnce(uniqueViolation()).mockRejectedValueOnce(second);

    await expect(service.upsert(fetched(), 'gw', null)).rejects.toBe(second);

    expect(importMock).toHaveBeenCalledTimes(2);
  });

  it('does not run it again after any other failure', async () => {
    const failure = new Error('db down');
    importMock.mockRejectedValue(failure);

    await expect(service.upsert(fetched(), 'gw', null)).rejects.toBe(failure);

    expect(importMock).toHaveBeenCalledTimes(1);
  });

  it('logs the versions that name another product', async () => {
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    importMock.mockResolvedValue({ ...result, skippedVersionIds: ['version:9'] });

    await service.upsert(fetched(), 'gw', null);

    expect(warned).toHaveBeenCalledWith(expect.stringContaining('version:9'));
  });
});
