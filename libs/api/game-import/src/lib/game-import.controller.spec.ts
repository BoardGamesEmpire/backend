import { GatewayCoordinatorClientService } from '@bge/coordinator';
import { JobStatus, ResourceType } from '@bge/database';
import { CodedHttpException, LocaleResolutionService, SEARCH_LANGUAGE_INVALID, t } from '@bge/i18n';
import { AbilityService, PoliciesGuard } from '@bge/permissions';
import { ListScopeNotComposedError } from '@bge/shared';
import { createMockAbilityService, createTestingModuleWithDb, paginationQuery } from '@bge/testing';
import { ClsServiceManager } from 'nestjs-cls';
import { defer, firstValueFrom, of } from 'rxjs';
import type { ImportGameDto } from './dto/import-start.dto';
import { GameImportController } from './game-import.controller';
import { ImportBatchStatus } from './interfaces/import-job.interface';
import { GameImportStatusService } from './services/import-status.service';
import { CORRELATION_ID_REUSED } from './utils/requested-games';

describe('GameImportController', () => {
  let controller: GameImportController;
  let startGameImport: jest.Mock;
  let storedLanguage: jest.Mock;
  let importStatus: { getBatchStatus: jest.Mock; listBatchesForUser: jest.Mock };

  const batchStatus = {
    batchId: 'batch-1',
    correlationId: 'corr-1',
    status: ImportBatchStatus.Completed,
    jobs: [
      {
        jobId: 'job-1',
        status: JobStatus.Completed,
        isExpansion: false,
        externalId: 'ext-1',
        gameId: 'game-1',
        gameTitle: 'Catan',
        thumbnail: null,
        platformGames: [{ platformId: 'plat-1', platformGameId: 'pg-1' }],
        startedAt: null,
        completedAt: null,
      },
    ],
  };

  beforeEach(async () => {
    importStatus = {
      getBatchStatus: jest.fn().mockResolvedValue(batchStatus),
      listBatchesForUser: jest.fn().mockResolvedValue({ rows: [batchStatus], total: 1 }),
    };

    startGameImport = jest.fn().mockReturnValue(
      of({
        correlationId: 'corr-1',
        batchId: 'batch-1',
        jobs: [{ gatewayId: 'bgg', externalId: '13', jobId: 'job-1' }],
      }),
    );

    storedLanguage = jest.fn().mockResolvedValue('de');

    const { module } = await createTestingModuleWithDb({
      controllers: [GameImportController],
      overrideGuards: [PoliciesGuard],
      providers: [
        {
          provide: GatewayCoordinatorClientService,
          useValue: {
            startGameImport,
          } satisfies Partial<jest.Mocked<GatewayCoordinatorClientService>>,
        },
        { provide: GameImportStatusService, useValue: importStatus },
        { provide: AbilityService, useValue: createMockAbilityService() },
        // A user who prefers German, which no import may read.
        { provide: LocaleResolutionService, useValue: { storedLanguage } },
      ],
    });

    controller = module.get(GameImportController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('startImport', () => {
    const start = (games: ImportGameDto[], searchLanguage: string | null | undefined = 'en') =>
      firstValueFrom(defer(() => controller.startImport({ correlationId: 'corr-1', games, searchLanguage })));
    const catan: ImportGameDto = { gatewayId: 'bgg', externalId: '13' };

    it('sends every game with its expansions, and answers a job for each game (#122)', async () => {
      const response = await start([
        { gatewayId: 'bgg', externalId: '13', expansionExternalIds: ['926'] },
        { gatewayId: 'igdb', externalId: '13' },
      ]);

      expect(startGameImport).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: 'corr-1',
          searchLanguage: 'en',
          games: [
            { gatewayId: 'bgg', externalId: '13', expansionExternalIds: ['926'] },
            { gatewayId: 'igdb', externalId: '13', expansionExternalIds: [] },
          ],
        }),
      );
      expect(response).toEqual({
        message: t('success.game_import.enqueued'),
        batchId: 'batch-1',
        correlationId: 'corr-1',
        jobs: [{ gatewayId: 'bgg', externalId: '13', jobId: 'job-1' }],
      });
    });

    it('passes an explicit language on in canonical form (#39)', async () => {
      await start([catan], 'PT-br');

      expect(startGameImport).toHaveBeenCalledWith(expect.objectContaining({ searchLanguage: 'pt-BR' }));
    });

    // Everyone on the server reads the game an import stores, so the
    // importer's own language must not decide it unasked.
    it.each([null, '', '  '])("never imports in the importer's own language unasked, sent %p (#39)", async (sent) => {
      await start([catan], sent);

      expect(startGameImport).toHaveBeenCalledTimes(1);
      expect(startGameImport.mock.calls[0][0].searchLanguage).toBeUndefined();
      expect(storedLanguage).not.toHaveBeenCalled();
    });

    it("never imports in the importer's own language unasked, sent nothing (#39)", async () => {
      await firstValueFrom(controller.startImport({ correlationId: 'corr-1', games: [catan] }));

      expect(startGameImport).toHaveBeenCalledTimes(1);
      expect(startGameImport.mock.calls[0][0].searchLanguage).toBeUndefined();
      expect(storedLanguage).not.toHaveBeenCalled();
    });

    it('refuses what is no language tag, and starts nothing (#39)', async () => {
      const refusal: unknown = await start([catan], 'english').catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(CodedHttpException);
      expect((refusal as CodedHttpException).getStatus()).toBe(400);
      expect((refusal as CodedHttpException).getResponse()).toMatchObject({ code: SEARCH_LANGUAGE_INVALID });
      expect(startGameImport).not.toHaveBeenCalled();
    });

    /** `count` games in all: one requested game, and the rest its expansions. */
    const gamesInAll = (count: number): ImportGameDto[] => [
      {
        gatewayId: 'bgg',
        externalId: 'base',
        expansionExternalIds: Array.from({ length: count - 1 }, (_, index) => `${index}`),
      },
    ];

    it('takes 1,000 games, counting expansions', async () => {
      await expect(start(gamesInAll(1_000))).resolves.toMatchObject({ batchId: 'batch-1' });
    });

    it('refuses more than 1,000 games, counting expansions, and starts nothing', async () => {
      const refusal: unknown = await start(gamesInAll(1_001)).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(CodedHttpException);
      expect((refusal as CodedHttpException).getStatus()).toBe(400);
      expect((refusal as CodedHttpException).getResponse()).toMatchObject({
        code: 'IMPORT_TOO_MANY_GAMES',
        max: 1_000,
        requested: 1_001,
      });
      expect(startGameImport).not.toHaveBeenCalled();
    });

    it('answers 409 when the correlation id started an import of different games (#900)', async () => {
      startGameImport.mockReturnValue(
        of({ correlationId: 'corr-1', batchId: '', jobs: [], refusalReason: CORRELATION_ID_REUSED }),
      );

      const refusal: unknown = await start([{ gatewayId: 'bgg', externalId: '13' }]).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(CodedHttpException);
      expect((refusal as CodedHttpException).getStatus()).toBe(409);
      expect((refusal as CodedHttpException).getResponse()).toMatchObject({ code: 'IMPORT_CORRELATION_ID_REUSED' });
    });
  });

  describe('getImportStatus', () => {
    it('resolves the batch status through the status service', async () => {
      const response = await firstValueFrom(controller.getImportStatus('batch-1'));

      expect(importStatus.getBatchStatus).toHaveBeenCalledWith('batch-1');
      expect(response).toBe(batchStatus);
    });
  });

  describe('listImports', () => {
    it("lists the acting user's batches with the given pagination", async () => {
      const pagination = paginationQuery({ limit: 5 });

      const response = await firstValueFrom(controller.listImports(pagination));

      expect(importStatus.listBatchesForUser).toHaveBeenCalledWith(pagination);
      expect(response).toEqual({
        batches: [batchStatus],
        pagination: { page: 1, limit: 5, total: 1, totalPages: 1, hasMore: false },
      });
    });

    // The service composes the `Job` scope; the envelope is where the guard
    // checks for it. Built inside a request with nothing composed, this
    // envelope must fail. An `Unscoped` envelope would pass and switch the
    // guard off for the route.
    // The name is asserted too: an envelope naming another swept type would
    // also fail, for the wrong reason.
    it('builds its envelope under the Job scope guard', async () => {
      const envelope = ClsServiceManager.getClsService().runWith({}, () =>
        firstValueFrom(controller.listImports(paginationQuery({ limit: 5 }))),
      );

      await expect(envelope).rejects.toThrow(ListScopeNotComposedError);
      await expect(envelope).rejects.toThrow(`intrinsic scope for '${ResourceType.Job}'`);
    });

    // #372: the batches are the rows, so `total` is a batch count — the value a
    // client needs to say how far back the import history goes.
    it('echoes the requested page and the service total', async () => {
      importStatus.listBatchesForUser.mockResolvedValue({ rows: [batchStatus], total: 23 });

      const response = await firstValueFrom(controller.listImports(paginationQuery({ page: 3, limit: 5 })));

      expect(response).toEqual(
        expect.objectContaining({
          pagination: { page: 3, limit: 5, total: 23, totalPages: 5, hasMore: true },
        }),
      );
    });
  });
});
