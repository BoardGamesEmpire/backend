import { SystemActorScope } from '@bge/actor-context';
import { StorageService } from '@bge/storage';
import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import { Logger } from '@nestjs/common';
import type { MediaUploadLimits } from '../upload/media-upload-settings';
import { MediaUploadSettings } from '../upload/media-upload-settings';
import { UploadStaging } from '../upload/upload-staging';
import { MediaUploadSweepService } from './upload-sweep.service';

const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date('2026-12-18T12:00:00Z');

const limits: MediaUploadLimits = {
  idleExpiryMs: 24 * HOUR_MS,
  maxMultipartBytes: 1n,
  maxOpenUploadsPerUser: 3,
  maxUploadBytes: 1n,
};

describe('MediaUploadSweepService (#62, #1252)', () => {
  let service: MediaUploadSweepService;
  let db: MockDatabaseService;
  let staging: jest.Mocked<Pick<UploadStaging, 'listStagedIds' | 'remove'>>;
  let storage: jest.Mocked<Pick<StorageService, 'delete'>>;
  let warn: jest.SpyInstance;
  const systemActorScope = { run: jest.fn((_reason: string, fn: () => unknown) => fn()) };

  beforeEach(async () => {
    jest.clearAllMocks();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    staging = { listStagedIds: jest.fn().mockResolvedValue([]), remove: jest.fn().mockResolvedValue(undefined) };
    storage = { delete: jest.fn().mockResolvedValue(undefined) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        MediaUploadSweepService,
        { provide: UploadStaging, useValue: staging },
        { provide: StorageService, useValue: storage },
        { provide: SystemActorScope, useValue: systemActorScope },
        { provide: MediaUploadSettings, useValue: { read: jest.fn().mockResolvedValue(limits) } },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(MediaUploadSweepService);
    db.mediaUpload.findMany.mockResolvedValue([] as never);
    db.mediaUpload.deleteMany.mockResolvedValue({ count: 1 } as never);
    db.$transaction.mockImplementation(async (fn) => fn(db));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs inside a named system actor scope (#1252)', async () => {
    await service.sweepOnInterval();

    expect(systemActorScope.run).toHaveBeenCalledWith('media-upload-sweep', expect.any(Function));
  });

  it('reads at most 200 expired uploads a tick (#1252)', async () => {
    await service.sweep(NOW);

    expect(db.mediaUpload.findMany).toHaveBeenCalledWith({
      where: { expiresAt: { lt: NOW } },
      select: { id: true, targetDriverSlug: true, targetDriverKey: true },
      orderBy: { id: 'asc' },
      take: 200,
    });
  });

  // A row whose bytes can't be deleted, such as one naming a driver that is no
  // longer configured, stays expired for good. A full batch of them must not
  // be read again every tick while later rows wait.
  it('starts each tick after the last full batch, so rows that keep failing do not hold back later ones (#1252)', async () => {
    const row = (id: string) => ({ id, targetDriverSlug: 'gone', targetDriverKey: `users/a/${id}` });
    const stuck = Array.from({ length: 200 }, (_, index) => row(`a${String(index).padStart(3, '0')}`));
    const table = [...stuck, row('b')];
    db.mediaUpload.findMany.mockImplementation((async ({ where }: { where: { id?: { gt: string } } }) =>
      table.filter(({ id }) => id > (where.id?.gt ?? '')).slice(0, 200)) as never);
    storage.delete.mockImplementation(async ({ driverKey }) => {
      if (driverKey !== 'users/a/b') {
        throw new Error('driver not registered');
      }
    });

    await expect(service.sweep(NOW)).resolves.toMatchObject({ expired: 0 });
    await expect(service.sweep(NOW)).resolves.toMatchObject({ expired: 1 });
    expect(staging.remove).toHaveBeenCalledWith('b');

    // The end of the table was reached, so the next tick tries the failed rows again.
    storage.delete.mockClear();
    await service.sweep(NOW);
    expect(storage.delete).toHaveBeenCalledWith({ driverSlug: 'gone', driverKey: 'users/a/a000' });
  });

  it('removes an expired upload with its staged file and the bytes its locator names (#1252)', async () => {
    db.mediaUpload.findMany.mockResolvedValue([
      { id: 'u1', targetDriverSlug: 'localdisk', targetDriverKey: 'users/a/u1' },
      { id: 'u2', targetDriverSlug: null, targetDriverKey: null },
    ] as never);

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 2, orphans: 0 });

    expect(db.mediaUpload.deleteMany).toHaveBeenCalledWith({
      where: { id: 'u1', expiresAt: { lt: NOW }, targetDriverSlug: 'localdisk', targetDriverKey: 'users/a/u1' },
    });
    expect(db.mediaUpload.deleteMany).toHaveBeenCalledWith({
      where: { id: 'u2', expiresAt: { lt: NOW }, targetDriverSlug: null, targetDriverKey: null },
    });
    expect(staging.remove).toHaveBeenCalledWith('u1');
    expect(staging.remove).toHaveBeenCalledWith('u2');
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: 'users/a/u1' });
  });

  // Each row goes in its own short transaction that holds the row's lock
  // while its bytes are deleted, so the locator outlives a failed delete;
  // the staged file goes only once the row's delete is committed (#1252).
  it("deletes an expired upload's bytes inside the transaction that deletes its row, then its staged file (#1252)", async () => {
    const order: string[] = [];
    db.mediaUpload.findMany.mockResolvedValue([
      { id: 'u1', targetDriverSlug: 'localdisk', targetDriverKey: 'users/a/u1' },
    ] as never);
    db.$transaction.mockImplementation((async (fn: (tx: MockDatabaseService) => Promise<unknown>) => {
      order.push('begin');
      const result = await fn(db);
      order.push('commit');
      return result;
    }) as never);
    db.mediaUpload.deleteMany.mockImplementation((async () => {
      order.push('delete-row');
      return { count: 1 };
    }) as never);
    storage.delete.mockImplementation(async () => {
      order.push('delete-bytes');
    });
    staging.remove.mockImplementation(async () => {
      order.push('remove-staged');
    });

    await service.sweep(NOW);

    expect(order).toEqual(['begin', 'delete-row', 'delete-bytes', 'commit', 'remove-staged']);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 30_000 });
  });

  // The guard on the delete is what makes two workers sweeping at once, or an
  // upload touched between the read and the delete, safe.
  it('keeps the staged file and bytes of an upload touched since it was read (#1252)', async () => {
    db.mediaUpload.findMany.mockResolvedValue([
      { id: 'u1', targetDriverSlug: 'localdisk', targetDriverKey: 'users/a/u1' },
    ] as never);
    db.mediaUpload.deleteMany.mockResolvedValue({ count: 0 } as never);

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 0, orphans: 0 });

    expect(staging.remove).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
  });

  // A finalize that claims the upload after the read records a locator the
  // sweep never saw. The locator is part of the delete's guard, so the row,
  // and the bytes it now names, stay for the next sweep to read (#1252).
  it('keeps an upload claimed since it was read, so its new locator is not lost (#1252)', async () => {
    db.mediaUpload.findMany.mockResolvedValue([{ id: 'u1', targetDriverSlug: null, targetDriverKey: null }] as never);
    db.mediaUpload.deleteMany.mockImplementation((async ({ where }: { where: { targetDriverKey: string | null } }) => ({
      count: where.targetDriverKey === 'users/a/u1' ? 1 : 0,
    })) as never);

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 0, orphans: 0 });

    expect(staging.remove).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
  });

  // The failed delete rolls the row's delete back, so the upload keeps its
  // locator, and its staged file, for the next sweep to try again (#1252).
  it('keeps an upload whose bytes cannot be deleted for the next sweep, logs it and sweeps on (#1252)', async () => {
    db.mediaUpload.findMany.mockResolvedValue([
      { id: 'u1', targetDriverSlug: 'localdisk', targetDriverKey: 'users/a/u1' },
      { id: 'u2', targetDriverSlug: 'localdisk', targetDriverKey: 'users/a/u2' },
    ] as never);
    storage.delete.mockRejectedValueOnce(new Error('disk gone'));

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 1, orphans: 0 });

    expect(storage.delete).toHaveBeenCalledTimes(2);
    expect(staging.remove).not.toHaveBeenCalledWith('u1');
    expect(staging.remove).toHaveBeenCalledWith('u2');
    expect(Logger.prototype.error).toHaveBeenCalledWith(expect.stringContaining('users/a/u1'), expect.anything());
  });

  it('logs a staged file it cannot remove and sweeps on (#1252)', async () => {
    db.mediaUpload.findMany.mockResolvedValue([
      { id: 'u1', targetDriverSlug: null, targetDriverKey: null },
      { id: 'u2', targetDriverSlug: null, targetDriverKey: null },
    ] as never);
    staging.remove.mockRejectedValueOnce(new Error('EBUSY'));

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 2, orphans: 0 });

    expect(staging.remove).toHaveBeenCalledWith('u2');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('u1'));
  });

  // A staged file with no row is left by a crash between the row's delete and
  // the file's; it goes once it is older than an idle window.
  it('removes a staged file older than the idle window that has no upload, and keeps one that has (#1252)', async () => {
    staging.listStagedIds.mockResolvedValue(['orphan', 'open']);
    db.mediaUpload.findMany.mockImplementation((async (args: { where: { id?: unknown } }) =>
      args.where.id ? [{ id: 'open' }] : []) as never);

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 0, orphans: 1 });

    expect(staging.listStagedIds).toHaveBeenCalledWith(new Date(NOW.getTime() - 24 * HOUR_MS));
    expect(db.mediaUpload.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['orphan', 'open'] } },
      select: { id: true },
    });
    expect(staging.remove).toHaveBeenCalledTimes(1);
    expect(staging.remove).toHaveBeenCalledWith('orphan');
  });

  it('asks for no rows when no staged file is old enough (#1252)', async () => {
    await service.sweep(NOW);

    expect(db.mediaUpload.findMany).toHaveBeenCalledTimes(1); // the expired rows only
    expect(staging.remove).not.toHaveBeenCalled();
  });
});
