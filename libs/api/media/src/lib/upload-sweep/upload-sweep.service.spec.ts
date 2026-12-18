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
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs inside a named system actor scope', async () => {
    await service.sweepOnInterval();

    expect(systemActorScope.run).toHaveBeenCalledWith('media-upload-sweep', expect.any(Function));
  });

  it('reads at most 200 expired uploads a tick', async () => {
    await service.sweep(NOW);

    expect(db.mediaUpload.findMany).toHaveBeenCalledWith({
      where: { expiresAt: { lt: NOW } },
      select: { id: true, targetDriverSlug: true, targetDriverKey: true },
      take: 200,
    });
  });

  it('removes an expired upload with its staged file and the bytes its locator names', async () => {
    db.mediaUpload.findMany.mockResolvedValue([
      { id: 'u1', targetDriverSlug: 'localdisk', targetDriverKey: 'users/a/u1' },
      { id: 'u2', targetDriverSlug: null, targetDriverKey: null },
    ] as never);

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 2, orphans: 0 });

    expect(db.mediaUpload.deleteMany).toHaveBeenCalledWith({ where: { id: 'u1', expiresAt: { lt: NOW } } });
    expect(staging.remove).toHaveBeenCalledWith('u1');
    expect(staging.remove).toHaveBeenCalledWith('u2');
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: 'users/a/u1' });
  });

  // The guard on the delete is what makes two workers sweeping at once, or an
  // upload touched between the read and the delete, safe.
  it('keeps the staged file and bytes of an upload touched since it was read', async () => {
    db.mediaUpload.findMany.mockResolvedValue([
      { id: 'u1', targetDriverSlug: 'localdisk', targetDriverKey: 'users/a/u1' },
    ] as never);
    db.mediaUpload.deleteMany.mockResolvedValue({ count: 0 } as never);

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 0, orphans: 0 });

    expect(staging.remove).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
  });

  it('logs a storage delete that fails and sweeps on (#1252)', async () => {
    db.mediaUpload.findMany.mockResolvedValue([
      { id: 'u1', targetDriverSlug: 'localdisk', targetDriverKey: 'users/a/u1' },
      { id: 'u2', targetDriverSlug: 'localdisk', targetDriverKey: 'users/a/u2' },
    ] as never);
    storage.delete.mockRejectedValueOnce(new Error('disk gone'));

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 2, orphans: 0 });

    expect(storage.delete).toHaveBeenCalledTimes(2);
    expect(staging.remove).toHaveBeenCalledWith('u2');
    expect(Logger.prototype.error).toHaveBeenCalledWith(expect.stringContaining('users/a/u1'), expect.anything());
  });

  it('logs a staged file it cannot remove and sweeps on', async () => {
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
  it('removes a staged file older than the idle window that has no upload, and keeps one that has', async () => {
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

  it('asks for no rows when no staged file is old enough', async () => {
    await service.sweep(NOW);

    expect(db.mediaUpload.findMany).toHaveBeenCalledTimes(1); // the expired rows only
    expect(staging.remove).not.toHaveBeenCalled();
  });
});
