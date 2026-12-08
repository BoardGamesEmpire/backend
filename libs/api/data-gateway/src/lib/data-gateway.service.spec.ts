import type { DataGateway } from '@bge/database';
import { Action, AuthType, DataGatewayCapability, Prisma, ResourceType } from '@bge/database';
import { GatewayConfigEventsService, hashGatewayConfig, VocabularySectionQueue } from '@bge/gateway-registry';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  batchTransactionCall,
  createMockAbilityService,
  createTestingModuleWithDb,
  paginationQuery,
  shippedReadReaches,
} from '@bge/testing';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DataGatewayService } from './data-gateway.service';
import { WITH_SECTIONS } from './data-gateway.view';
import type { CreateDataGatewayDto, UpdateDataGatewayDto } from './dto';

const COND = { id: 'sentinel-condition' };
/** The live row update and delete read before they write: a remote DataGateway's. */
const LIVE = { disabledCapabilities: [], pluginId: null } as unknown as DataGateway;
const COMPOSED_LIST_WHERE = { AND: [{ AND: [COND] }, { deletedAt: null }] };

/** Prisma's answer when a statement's `where` matches no row. */
const noRowMatched = () =>
  new Prisma.PrismaClientKnownRequestError('not found', { code: 'P2025', clientVersion: 'test' });

describe('DataGatewayService', () => {
  let service: DataGatewayService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let configEvents: jest.Mocked<Pick<GatewayConfigEventsService, 'publish'>>;
  let sectionQueue: jest.Mocked<Pick<VocabularySectionQueue, 'enqueue'>>;
  let compose: jest.SpyInstance;

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([COND]);
    configEvents = { publish: jest.fn().mockResolvedValue(undefined) };
    sectionQueue = { enqueue: jest.fn().mockResolvedValue(undefined) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        DataGatewayService,
        // The REAL composer over the mocked ability service, so the where-clause
        // assertions below test the merge the list actually depends on.
        ScopeComposer,
        { provide: GatewayConfigEventsService, useValue: configEvents },
        { provide: VocabularySectionQueue, useValue: sectionQueue },
        { provide: AbilityService, useValue: abilityService },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(DataGatewayService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');
  });

  afterEach(() => jest.clearAllMocks());

  it('getAll composes DataGateway as unscoped, with the deletedAt filter beside it', async () => {
    db.dataGateway.findMany.mockResolvedValue([]);
    db.dataGateway.count.mockResolvedValue(0);

    await service.getAll(paginationQuery({ limit: 20 }));

    expect(compose).toHaveBeenCalledWith(
      ResourceType.DataGateway,
      Action.read,
      expect.objectContaining({ kind: 'unscoped', reason: expect.any(String) }),
    );
    expect(db.dataGateway.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: COMPOSED_LIST_WHERE }));
  });

  // The Unscoped reason is a claim about the catalog, and this is where it is
  // checked: a conditioned read granted later fails here, beside the
  // declaration it would falsify, and not only in the catalog's own pin.
  it('stays unscoped only while every catalog role that reads gateways reads every row', () => {
    expect(new Set(shippedReadReaches(ResourceType.DataGateway))).toEqual(new Set(['every row']));
  });

  // #372: one snapshot for rows and count, and the same `where` for both — a
  // count that dropped the `deletedAt` filter would total the tombstones too.
  it('counts through the same where as the rows, in one REPEATABLE READ transaction', async () => {
    db.dataGateway.findMany.mockResolvedValue([]);
    db.dataGateway.count.mockResolvedValue(3);

    const page = await service.getAll(paginationQuery({ limit: 20 }));

    expect(db.dataGateway.count).toHaveBeenCalledWith({ where: COMPOSED_LIST_WHERE });
    expect(page).toEqual({ rows: [], total: 3 });

    const { operations, options } = batchTransactionCall(db);
    expect(operations).toHaveLength(2);
    expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  });

  // Every admin route answers with the row's sections beside its interview (#718).
  it('reads every row it returns with its sections', async () => {
    db.dataGateway.findMany.mockResolvedValue([]);
    db.dataGateway.count.mockResolvedValue(1);
    db.dataGateway.findUniqueOrThrow.mockResolvedValue({ id: 'gw-1' } as DataGateway);
    db.dataGateway.findFirst.mockResolvedValue(LIVE);
    db.dataGateway.create.mockResolvedValue({ id: 'gw-1' } as DataGateway);
    db.dataGateway.update.mockResolvedValue({ id: 'gw-1' } as DataGateway);

    await service.getAll(paginationQuery({ limit: 20 }));
    await service.getById('gw-1');
    await service.create({ name: 'BGG' } as CreateDataGatewayDto);
    await service.update('gw-1', { name: 'New' } as UpdateDataGatewayDto);
    await service.delete('gw-1');

    const include = expect.objectContaining({ include: WITH_SECTIONS });
    expect(db.dataGateway.findMany).toHaveBeenCalledWith(include);
    expect(db.dataGateway.findUniqueOrThrow).toHaveBeenCalledWith(include);
    expect(db.dataGateway.create).toHaveBeenCalledWith(include);
    expect(db.dataGateway.update).toHaveBeenCalledTimes(2);
    expect(db.dataGateway.update).toHaveBeenNthCalledWith(1, include);
    expect(db.dataGateway.update).toHaveBeenNthCalledWith(2, include);
  });

  it('getById → read, ANDed with the deletedAt filter', async () => {
    db.dataGateway.findUniqueOrThrow.mockResolvedValue({ id: 'gw-1' } as DataGateway);

    await service.getById('gw-1');

    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.DataGateway, Action.read);
    expect(db.dataGateway.findUniqueOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'gw-1', AND: [COND, { deletedAt: null }] }) }),
    );
  });

  // A key's scope can pin update to one DataGateway beside read on all, so a
  // route that writes finds its row under its own action's conditions.
  it('getById → the action it is asked for', async () => {
    db.dataGateway.findUniqueOrThrow.mockResolvedValue({ id: 'gw-1' } as DataGateway);

    await service.getById('gw-1', Action.update);

    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.DataGateway, Action.update);
    expect(abilityService.getCurrentResourceConditions).not.toHaveBeenCalledWith(ResourceType.DataGateway, Action.read);
  });

  it('create does not filter by abilities and publishes a created event', async () => {
    db.dataGateway.create.mockResolvedValue({ id: 'gw-1' } as DataGateway);

    await service.create({ name: 'BGG' } as CreateDataGatewayDto);

    expect(abilityService.getCurrentResourceConditions).not.toHaveBeenCalled();
    expect(configEvents.publish).toHaveBeenCalledWith(expect.objectContaining({ changeType: 'created' }));
  });

  it('update → update, on live rows only', async () => {
    db.dataGateway.findFirst.mockResolvedValue(LIVE);
    db.dataGateway.update.mockResolvedValue({ id: 'gw-1' } as DataGateway);

    await service.update('gw-1', { name: 'New' } as UpdateDataGatewayDto);

    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.DataGateway, Action.update);
    expect(db.dataGateway.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'gw-1', deletedAt: null, AND: [COND] }) }),
    );
  });

  // Every read already hides a tombstone, so a write that still found one would
  // re-enable, reconnect or re-delete a gateway the API says does not exist.
  it('update treats a soft-deleted gateway as not found', async () => {
    db.dataGateway.findFirst.mockResolvedValue(null);

    await expect(service.update('gw-1', { enabled: true } as UpdateDataGatewayDto)).rejects.toThrow(NotFoundException);

    expect(db.dataGateway.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'gw-1', deletedAt: null } }),
    );
    expect(db.dataGateway.update).not.toHaveBeenCalled();
    expect(configEvents.publish).not.toHaveBeenCalled();
  });

  // #715: the switches are stored the way the interview stores its lists, in
  // the enum's order with no repeats, so an unchanged list writes identically.
  describe('capability switches', () => {
    const stored = {
      id: 'gw-1',
      connectionUrl: 'localhost',
      connectionPort: 50051,
      authType: 'None',
      authParameters: { apiKey: 'secret' },
    } as unknown as DataGateway;

    beforeEach(() => {
      db.dataGateway.findFirst.mockResolvedValue(LIVE);
      db.dataGateway.update.mockResolvedValue(stored);
    });

    it('stores the list de-duplicated, in enum order', async () => {
      await service.update('gw-1', {
        disabledCapabilities: [
          DataGatewayCapability.ListLanguages,
          DataGatewayCapability.Search,
          DataGatewayCapability.Search,
        ],
      });

      expect(db.dataGateway.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            disabledCapabilities: [DataGatewayCapability.Search, DataGatewayCapability.ListLanguages],
          }),
        }),
      );
    });

    it('stores an empty list, switching every capability back on', async () => {
      await service.update('gw-1', { disabledCapabilities: [] });

      expect(db.dataGateway.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ disabledCapabilities: [] }) }),
      );
    });

    it('leaves the list alone when the patch does not name it', async () => {
      await service.update('gw-1', { name: 'x' });

      expect(db.dataGateway.update.mock.calls[0][0].data).not.toHaveProperty('disabledCapabilities');
    });

    // A switch changes no connection setting, so the worker's reconnect check
    // sees the same hash and leaves the connection up.
    it('publishes updated with the connection hash unchanged', async () => {
      const before = { ...stored, disabledCapabilities: [] } as DataGateway;
      db.dataGateway.update.mockResolvedValue({ ...stored, disabledCapabilities: [DataGatewayCapability.Search] });

      await service.update('gw-1', { disabledCapabilities: [DataGatewayCapability.Search] });

      expect(configEvents.publish).toHaveBeenCalledWith(
        expect.objectContaining({ changeType: 'updated', configHash: hashGatewayConfig(before) }),
      );
    });

    // Its list would otherwise load only after the next interview, up to a
    // day later (#718).
    describe('a list switched back on', () => {
      const { ListCategories, ListMechanics, ListPlatforms, Search } = DataGatewayCapability;

      beforeEach(() => {
        db.dataGateway.findFirst.mockResolvedValue({
          ...LIVE,
          disabledCapabilities: [ListPlatforms, ListCategories, Search],
        } as unknown as DataGateway);
      });

      it('queues the list jobs of the declared lists switched back on', async () => {
        db.dataGateway.update.mockResolvedValue({
          ...stored,
          capabilities: [ListPlatforms, ListMechanics, Search],
          disabledCapabilities: [ListCategories],
        } as DataGateway);

        await service.update('gw-1', { disabledCapabilities: [ListCategories] });

        expect(sectionQueue.enqueue).toHaveBeenCalledWith('gw-1', [ListPlatforms], [ListCategories]);
      });

      it('queues nothing when no declared list was switched back on', async () => {
        db.dataGateway.update.mockResolvedValue({
          ...stored,
          capabilities: [ListMechanics, Search],
          disabledCapabilities: [ListMechanics],
        } as DataGateway);

        await service.update('gw-1', { disabledCapabilities: [ListMechanics] });

        expect(sectionQueue.enqueue).not.toHaveBeenCalled();
      });

      it('queues nothing when the patch does not name the switches', async () => {
        db.dataGateway.update.mockResolvedValue({
          ...stored,
          capabilities: [ListPlatforms, ListCategories],
          disabledCapabilities: [ListPlatforms, ListCategories, Search],
        } as DataGateway);

        await service.update('gw-1', { name: 'x' });

        expect(sectionQueue.enqueue).not.toHaveBeenCalled();
      });

      // A queue whose Redis is unreachable hangs rather than rejects.
      it('answers without waiting for the jobs to be queued', async () => {
        sectionQueue.enqueue.mockReturnValue(new Promise(() => undefined));
        db.dataGateway.update.mockResolvedValue({
          ...stored,
          capabilities: [ListPlatforms],
          disabledCapabilities: [],
        } as DataGateway);

        await expect(service.update('gw-1', { disabledCapabilities: [] })).resolves.toBeDefined();
      });
    });
  });

  it('update rejects an empty patch', async () => {
    await expect(service.update('gw-1', {} as UpdateDataGatewayDto)).rejects.toThrow(BadRequestException);
  });

  // A plugin DataGateway's row comes from installing its plugin, and the
  // coordinator builds its driver itself, so the row has no connection
  // settings for an admin to change. The database refuses them on that row,
  // which would otherwise answer a 500 (#1083).
  describe("a plugin's row", () => {
    const PLUGIN_ROW = { disabledCapabilities: [], pluginId: 'plugin-1' } as unknown as DataGateway;

    beforeEach(() => {
      db.dataGateway.findFirst.mockResolvedValue(PLUGIN_ROW);
      db.dataGateway.update.mockResolvedValue({ ...PLUGIN_ROW, id: 'gw-1' } as DataGateway);
    });

    // Null too: it's a value sent for a field the row doesn't have.
    it.each([
      ['connectionUrl', 'localhost'],
      ['connectionUrl', null],
      ['connectionPort', 50051],
      ['connectionPort', null],
      ['authType', AuthType.None],
      ['authType', null],
      ['authParameters', { apiKey: 'secret' }],
      ['authParameters', null],
    ] as const)("refuses a connection field on a plugin's row (#1083): %s set to %p", async (field, value) => {
      const refusal = service.update('gw-1', { [field]: value } as unknown as UpdateDataGatewayDto);

      await expect(refusal).rejects.toMatchObject({
        status: 422,
        response: {
          code: 'DATA_GATEWAY_PLUGIN_CONNECTION_FIELDS',
          message: expect.objectContaining({ key: 'errors.data_gateway.plugin_connection_fields' }),
        },
      });
      expect(db.dataGateway.update).not.toHaveBeenCalled();
      expect(configEvents.publish).not.toHaveBeenCalled();
    });

    // What an admin may still change: everything but how it is reached (#1083).
    it("renames and disables a plugin's row (#1083)", async () => {
      const patch = { name: 'Renamed', description: 'Described', enabled: false };

      await service.update('gw-1', patch);

      expect(db.dataGateway.update).toHaveBeenCalledWith(expect.objectContaining({ data: patch }));
      expect(configEvents.publish).toHaveBeenCalledWith(expect.objectContaining({ changeType: 'updated' }));
    });
  });

  // The DTO lets null through every optional field, and the database refuses
  // a remote row without its connection settings, as a 500 (#1083).
  describe("a remote row's connection fields", () => {
    beforeEach(() => {
      db.dataGateway.findFirst.mockResolvedValue(LIVE);
      db.dataGateway.update.mockResolvedValue({ ...LIVE, id: 'gw-1' } as DataGateway);
    });

    it.each(['connectionUrl', 'connectionPort', 'authType'] as const)(
      "refuses null for a remote row's connection field (#1083): %s",
      async (field) => {
        const refusal = service.update('gw-1', { [field]: null } as unknown as UpdateDataGatewayDto);

        await expect(refusal).rejects.toMatchObject({
          status: 422,
          response: {
            code: 'DATA_GATEWAY_CONNECTION_FIELD_REQUIRED',
            message: expect.objectContaining({ key: 'errors.data_gateway.connection_field_required' }),
          },
        });
        expect(db.dataGateway.update).not.toHaveBeenCalled();
        expect(configEvents.publish).not.toHaveBeenCalled();
      },
    );

    // As before: null credentials mean "leave them", like leaving the field out.
    it('leaves the stored credentials alone when authParameters is null (#1083)', async () => {
      await service.update('gw-1', { name: 'x', authParameters: null });

      expect(db.dataGateway.update.mock.calls[0][0].data).not.toHaveProperty('authParameters');
    });

    it('still changes where a remote row is reached (#1083)', async () => {
      const patch = { connectionUrl: 'bgg.local', connectionPort: 50052, authType: AuthType.Bearer };

      await service.update('gw-1', patch);

      expect(db.dataGateway.update).toHaveBeenCalledWith(expect.objectContaining({ data: patch }));
    });
  });

  it('delete → delete (soft) and publishes a deleted event', async () => {
    db.dataGateway.findFirst.mockResolvedValue(LIVE);
    db.dataGateway.update.mockResolvedValue({ id: 'gw-1' } as DataGateway);

    await service.delete('gw-1');

    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.DataGateway, Action.delete);
    expect(db.dataGateway.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'gw-1', deletedAt: null, AND: [COND] }),
        data: expect.objectContaining({ deletedAt: expect.any(Date) }),
      }),
    );
    expect(configEvents.publish).toHaveBeenCalledWith(expect.objectContaining({ changeType: 'deleted' }));
  });

  // Deleting the row alone would leave the plugin with no DataGateway to
  // answer through, and uninstalling keeps it for its game sources (#1083).
  it("refuses to delete a plugin's row, which even uninstalling keeps (#1083)", async () => {
    db.dataGateway.findFirst.mockResolvedValue({ ...LIVE, pluginId: 'plugin-1' } as DataGateway);
    db.dataGateway.update.mockResolvedValue({ id: 'gw-1' } as DataGateway);

    await expect(service.delete('gw-1')).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'DATA_GATEWAY_PLUGIN_ROW_DELETE',
        message: expect.objectContaining({ key: 'errors.data_gateway.plugin_row_delete' }),
      },
    });
    expect(db.dataGateway.update).not.toHaveBeenCalled();
    expect(configEvents.publish).not.toHaveBeenCalled();
  });

  it('delete throws NotFound for a missing gateway', async () => {
    db.dataGateway.findFirst.mockResolvedValue(null);
    await expect(service.delete('gw-1')).rejects.toThrow(NotFoundException);
  });

  it('delete treats an already soft-deleted gateway as not found', async () => {
    db.dataGateway.findFirst.mockResolvedValue(null);

    await expect(service.delete('gw-1')).rejects.toThrow(NotFoundException);

    expect(db.dataGateway.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'gw-1', deletedAt: null } }),
    );
    expect(db.dataGateway.update).not.toHaveBeenCalled();
    expect(configEvents.publish).not.toHaveBeenCalled();
  });

  // The read saw a live row, but the write, which carries the caller's
  // ceiling, matched none: the ceiling excludes that gateway, or a delete
  // landed between the two statements. Either way it is a refusal naming the
  // action, and nothing is published.
  it('update refuses a live gateway its scoped write does not reach', async () => {
    db.dataGateway.findFirst.mockResolvedValue(LIVE);
    db.dataGateway.update.mockRejectedValue(noRowMatched());

    const refusal = service.update('gw-1', { name: 'New' } as UpdateDataGatewayDto);

    await expect(refusal).rejects.toThrow(ForbiddenException);
    await expect(refusal).rejects.toMatchObject({
      response: expect.objectContaining({ key: 'common.forbidden.update' }),
    });
    expect(configEvents.publish).not.toHaveBeenCalled();
  });

  it('delete refuses a live gateway its scoped write does not reach', async () => {
    db.dataGateway.findFirst.mockResolvedValue(LIVE);
    db.dataGateway.update.mockRejectedValue(noRowMatched());

    const refusal = service.delete('gw-1');

    await expect(refusal).rejects.toThrow(ForbiddenException);
    await expect(refusal).rejects.toMatchObject({
      response: expect.objectContaining({ key: 'common.forbidden.delete' }),
    });
    expect(configEvents.publish).not.toHaveBeenCalled();
  });

  // A 404 is the client's answer, not a server fault. Logged at error level it
  // is indistinguishable from a real defect to log-based alerting.
  describe('error logging', () => {
    let errorLog: jest.SpyInstance;
    let debugLog: jest.SpyInstance;

    beforeEach(() => {
      errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      debugLog = jest.spyOn(Logger.prototype, 'debug').mockImplementation();
    });

    afterEach(() => {
      errorLog.mockRestore();
      debugLog.mockRestore();
    });

    it('getById answers an unknown id with a 404 and no error log', async () => {
      db.dataGateway.findUniqueOrThrow.mockRejectedValue(noRowMatched());

      await expect(service.getById('gw-1')).rejects.toThrow(NotFoundException);
      expect(errorLog).not.toHaveBeenCalled();
      expect(debugLog).toHaveBeenCalledWith('Fetching DataGateway with ID gw-1: the scoped read matched no row');
    });

    it('update answers an unknown id with a 404 and no error log', async () => {
      db.dataGateway.findFirst.mockResolvedValue(null);

      await expect(service.update('gw-1', { name: 'New' } as UpdateDataGatewayDto)).rejects.toThrow(NotFoundException);
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('delete answers an unknown id with a 404 and no error log', async () => {
      db.dataGateway.findFirst.mockResolvedValue(null);

      await expect(service.delete('gw-1')).rejects.toThrow(NotFoundException);
      expect(errorLog).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'update',
        run: (service: DataGatewayService) => service.update('gw-1', { name: 'New' } as UpdateDataGatewayDto),
        doing: 'Updating',
      },
      { name: 'delete', run: (service: DataGatewayService) => service.delete('gw-1'), doing: 'Deleting' },
    ])('$name logs a scoped write that matched no row at debug, and no error (#238)', async ({ run, doing }) => {
      db.dataGateway.findFirst.mockResolvedValue(LIVE);
      db.dataGateway.update.mockRejectedValue(noRowMatched());

      await expect(run(service)).rejects.toThrow(ForbiddenException);
      expect(debugLog).toHaveBeenCalledWith(`${doing} DataGateway with ID gw-1: the scoped write matched no row`);
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('still logs an unexpected failure at error level', async () => {
      const failure = new Error('connection reset');
      db.dataGateway.findUniqueOrThrow.mockRejectedValue(failure);

      await expect(service.getById('gw-1')).rejects.toBe(failure);
      expect(errorLog).toHaveBeenCalledWith('Error fetching DataGateway with ID gw-1: connection reset', failure.stack);
    });

    it.each([
      {
        name: 'update',
        run: (service: DataGatewayService) => service.update('gw-1', { name: 'New' } as UpdateDataGatewayDto),
        doing: 'updating',
      },
      { name: 'delete', run: (service: DataGatewayService) => service.delete('gw-1'), doing: 'deleting' },
    ])(
      '$name still logs an unexpected failure with its message and stack, and rethrows it unchanged (#238)',
      async ({ run, doing }) => {
        const failure = new Error('db down');
        db.dataGateway.findFirst.mockResolvedValue(LIVE);
        db.dataGateway.update.mockRejectedValue(failure);

        await expect(run(service)).rejects.toBe(failure);
        expect(errorLog).toHaveBeenCalledWith(`Error ${doing} DataGateway with ID gw-1: db down`, failure.stack);
      },
    );

    // Only a client error is a refusal: a 5xx `HttpException` is a server
    // failure, and still gets the error log (#238).
    it('logs a 5xx HttpException as a failure', async () => {
      const failure = new InternalServerErrorException();
      db.dataGateway.findFirst.mockResolvedValue(LIVE);
      db.dataGateway.update.mockRejectedValue(failure);

      await expect(service.update('gw-1', { name: 'New' } as UpdateDataGatewayDto)).rejects.toBe(failure);
      expect(errorLog).toHaveBeenCalledWith(
        `Error updating DataGateway with ID gw-1: ${failure.message}`,
        failure.stack,
      );
    });
  });
});
