import { Action, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import { createTestingModuleWithDb } from '@bge/testing';
import { Logger } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { firstValueFrom, of, throwError } from 'rxjs';
import { ExpansionsQueryDto } from './dto/expansions-query.dto';
import { FamiliesQueryDto } from './dto/families-query.dto';
import { SearchQueryDto } from './dto/search-query.dto';
import type { GameSearchResponseDto } from './dto/search-response.dto';
import {
  GAME_EXPANSIONS_PATH,
  GAME_FAMILIES_PATH,
  GAME_SEARCH_PATH,
  GameSearchController,
} from './game-search.controller';
import { GameSearchService } from './game-search.service';

describe('GameSearchController', () => {
  let controller: GameSearchController;
  let searchService: jest.Mocked<GameSearchService>;

  const mockSearchService = {
    search: jest.fn(),
    fetchExpansions: jest.fn(),
    fetchFamilies: jest.fn(),
  } satisfies Partial<jest.Mocked<GameSearchService>>;

  beforeEach(async () => {
    const { module } = await createTestingModuleWithDb({
      controllers: [GameSearchController],
      overrideGuards: [PoliciesGuard],
      providers: [{ provide: GameSearchService, useValue: mockSearchService }],
    });

    controller = module.get(GameSearchController);
    searchService = module.get(GameSearchService);
  });

  afterEach(() => jest.clearAllMocks());

  const makeDto = (overrides?: Partial<SearchQueryDto>): SearchQueryDto =>
    plainToInstance(SearchQueryDto, {
      query: 'Gloomhaven',
      gatewayIds: ['igdb-gw-1'],
      includeLocal: true,
      includeExternal: true,
      offset: 0,
      ...overrides,
    });

  const makeResponse = (overrides?: Partial<GameSearchResponseDto>): GameSearchResponseDto => ({
    correlationId: 'corr-1',
    filter: { gameTypes: [], excludedGameTypes: [] },
    resultsBySource: {},
    ...overrides,
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  // The api withholds these paths' queries, what someone searches for or looks
  // at among them, from logs and traces, so they must be the addresses the
  // routes are served at.
  it.each([
    ['search', GAME_SEARCH_PATH],
    ['expansions', GAME_EXPANSIONS_PATH],
    ['families', GAME_FAMILIES_PATH],
  ] as const)('serves %s at the path whose query the api withholds (#876)', (handler, path) => {
    const base = Reflect.getMetadata(PATH_METADATA, GameSearchController);
    const route = Reflect.getMetadata(PATH_METADATA, GameSearchController.prototype[handler]);

    expect(`/api/${base}${route === '/' ? '' : `/${route}`}`).toBe(path);
  });

  // Their queries are withheld for naming what someone looks at, so a log line
  // names the DataGateway alone (#876).
  it('logs only the DataGateway of a request for a game’s expansions or families', async () => {
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    const named = { gatewayId: 'bgg', externalId: 'sekret-id' };

    try {
      controller.expansions(plainToInstance(ExpansionsQueryDto, named));
      controller.expansions(plainToInstance(ExpansionsQueryDto, { gameId: 'sekret-game' }));
      controller.families(plainToInstance(FamiliesQueryDto, named));
      controller.families(plainToInstance(FamiliesQueryDto, { gatewayId: 'bgg', familyExternalId: 'sekret-family' }));

      const logged = JSON.stringify(debug.mock.calls);
      expect(debug).toHaveBeenCalledTimes(4);
      expect(logged).toContain('bgg');
      expect(logged).not.toContain('sekret');
    } finally {
      debug.mockRestore();
    }
  });

  it('delegates to GameSearchService.search with the query DTO', async () => {
    const dto = makeDto();
    const response = makeResponse();
    searchService.search.mockReturnValue(of(response));

    await firstValueFrom(controller.search(dto));

    expect(searchService.search).toHaveBeenCalledWith(dto);
    expect(searchService.search).toHaveBeenCalledTimes(1);
  });

  // An Admin can follow this line while the server runs (#876).
  it('leaves the search text out of its debug line (#876)', async () => {
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    searchService.search.mockReturnValue(of(makeResponse()));

    try {
      await firstValueFrom(controller.search(makeDto({ query: 'sekret-search' })));

      expect(debug).toHaveBeenCalledWith('REST search: gateways=[igdb-gw-1]');
      expect(JSON.stringify(debug.mock.calls)).not.toContain('sekret-search');
    } finally {
      debug.mockRestore();
    }
  });

  it('returns the SearchResponseDto from the service', async () => {
    const dto = makeDto();
    const response = makeResponse({
      resultsBySource: {
        'igdb-gw-1': [
          {
            entity: 'game',
            externalId: '174430',
            title: 'Gloomhaven',
            contentType: 'CONTENT_TYPE_BASE_GAME',
            gameType: null,
            inSystem: false,
            platforms: [],
            availableReleases: [],
            baseGameExternalIds: [],
          },
        ],
      },
    });
    searchService.search.mockReturnValue(of(response));

    const result = await firstValueFrom(controller.search(dto));

    expect(result.correlationId).toBe('corr-1');
    expect(result.resultsBySource['igdb-gw-1']).toHaveLength(1);
    expect(result.resultsBySource['igdb-gw-1'][0].title).toBe('Gloomhaven');
  });

  it('propagates service errors to the caller', async () => {
    searchService.search.mockReturnValue(throwError(() => new Error('coordinator down')));

    await expect(firstValueFrom(controller.search(makeDto()))).rejects.toThrow('coordinator down');
  });

  it('passes through optional DTO fields when present', async () => {
    const dto = makeDto({ searchLanguage: 'de', limit: 10, offset: 5 });
    searchService.search.mockReturnValue(of(makeResponse()));

    await firstValueFrom(controller.search(dto));

    expect(searchService.search).toHaveBeenCalledWith(
      expect.objectContaining({ searchLanguage: 'de', limit: 10, offset: 5 }),
    );
  });

  /** #1067. A base game's expansions at its DataGateways, at `GET /games/search/expansions`. */
  describe('expansions', () => {
    /** What each policy handler on `handler` asks of an ability that records the question. */
    const askedBy = (handler: object) => {
      const handlers = Reflect.getMetadata(CHECK_POLICIES_KEY, handler) as Array<(ability: AppAbility) => boolean>;
      const can = jest.fn().mockReturnValue(true);

      handlers.forEach((policy) => policy({ can } as unknown as AppAbility));

      return can.mock.calls;
    };

    it('delegates to GameSearchService.fetchExpansions with the query DTO', async () => {
      const dto = plainToInstance(ExpansionsQueryDto, { gatewayId: 'bgg', externalId: '13' });
      searchService.fetchExpansions.mockReturnValue(of(makeResponse()));

      await firstValueFrom(controller.expansions(dto));

      expect(searchService.fetchExpansions).toHaveBeenCalledWith(dto);
    });

    it('is served at expansions, under games/search', () => {
      expect(Reflect.getMetadata(PATH_METADATA, GameSearchController.prototype.expansions)).toBe('expansions');
    });

    it('asks for a read of Game, as search does', () => {
      expect(askedBy(GameSearchController.prototype.expansions)).toEqual([[Action.read, ResourceType.Game]]);
      expect(askedBy(GameSearchController.prototype.search)).toEqual([[Action.read, ResourceType.Game]]);
    });
  });

  /** #1450. The games in a DataGateway search result's families, at `GET /games/search/families`. */
  describe('families', () => {
    const askedBy = (handler: object) => {
      const handlers = Reflect.getMetadata(CHECK_POLICIES_KEY, handler) as Array<(ability: AppAbility) => boolean>;
      const can = jest.fn().mockReturnValue(true);

      handlers.forEach((policy) => policy({ can } as unknown as AppAbility));

      return can.mock.calls;
    };

    it('delegates to GameSearchService.fetchFamilies with the query DTO', async () => {
      const dto = plainToInstance(FamiliesQueryDto, { gatewayId: 'bgg', externalId: '13' });
      searchService.fetchFamilies.mockReturnValue(of({ correlationId: 'corr-1', families: [] }));

      await expect(firstValueFrom(controller.families(dto))).resolves.toEqual({
        correlationId: 'corr-1',
        families: [],
      });
      expect(searchService.fetchFamilies).toHaveBeenCalledWith(dto);
    });

    it('is served at families, under games/search', () => {
      expect(Reflect.getMetadata(PATH_METADATA, GameSearchController.prototype.families)).toBe('families');
    });

    it('asks for a read of Game, as search and expansions do', () => {
      expect(askedBy(GameSearchController.prototype.families)).toEqual([[Action.read, ResourceType.Game]]);
    });
  });
});
