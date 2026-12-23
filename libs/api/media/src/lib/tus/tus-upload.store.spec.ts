import { Prisma } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import { Upload } from '@tus/utils';
import { TusUploadStore } from './tus-upload.store';

const UPLOAD_ID = 'upload1';

describe('TusUploadStore (#62)', () => {
  let store: TusUploadStore;
  let db: MockDatabaseService;

  beforeEach(async () => {
    const ctx = await createTestingModuleWithDb({ providers: [TusUploadStore] });

    db = ctx.db;
    store = ctx.module.get(TusUploadStore);
  });

  describe('get', () => {
    it("revives the row's tus record into an Upload", async () => {
      db.mediaUpload.findUnique.mockResolvedValue({
        tusUpload: {
          id: UPLOAD_ID,
          size: 300000,
          offset: 100000,
          metadata: { filename: 'cat.png', filetype: 'image/png' },
          creation_date: '2026-12-18T12:00:00.000Z',
        },
      } as never);

      const upload = await store.get(UPLOAD_ID);

      expect(db.mediaUpload.findUnique).toHaveBeenCalledWith({
        where: { id: UPLOAD_ID },
        select: { tusUpload: true },
      });
      expect(upload).toBeInstanceOf(Upload);
      expect(upload).toMatchObject({
        id: UPLOAD_ID,
        size: 300000,
        offset: 100000,
        metadata: { filename: 'cat.png', filetype: 'image/png' },
        creation_date: '2026-12-18T12:00:00.000Z',
      });
    });

    it('answers undefined for an id with no row, so tus reports the upload as not found (#62)', async () => {
      db.mediaUpload.findUnique.mockResolvedValue(null as never);

      await expect(store.get('unknown')).resolves.toBeUndefined();
    });

    it('answers undefined for a row tus has written no record to (#62)', async () => {
      db.mediaUpload.findUnique.mockResolvedValue({ tusUpload: null } as never);

      await expect(store.get(UPLOAD_ID)).resolves.toBeUndefined();
    });

    it('answers undefined for a record that is not the shape tus writes (#62)', async () => {
      db.mediaUpload.findUnique.mockResolvedValue({ tusUpload: { id: UPLOAD_ID, offset: 'ten' } } as never);

      await expect(store.get(UPLOAD_ID)).resolves.toBeUndefined();
    });
  });

  describe('set', () => {
    it("writes the record to the upload's row (#62)", async () => {
      db.mediaUpload.update.mockResolvedValue({} as never);
      const upload = new Upload({
        id: UPLOAD_ID,
        size: 300000,
        offset: 0,
        metadata: { filename: 'cat.png', filetype: 'image/png' },
        creation_date: '2026-12-18T12:00:00.000Z',
      });

      await store.set(UPLOAD_ID, upload);

      expect(db.mediaUpload.update).toHaveBeenCalledWith({
        where: { id: UPLOAD_ID },
        data: {
          tusUpload: {
            id: UPLOAD_ID,
            size: 300000,
            offset: 0,
            metadata: { filename: 'cat.png', filetype: 'image/png' },
            creation_date: '2026-12-18T12:00:00.000Z',
          },
        },
      });
    });

    it('round-trips an Upload through JSON unchanged (#62)', async () => {
      const upload = new Upload({
        id: UPLOAD_ID,
        size: 300000,
        offset: 100000,
        metadata: { filename: 'cat.png', filetype: 'image/png', empty: null },
        creation_date: '2026-12-18T12:00:00.000Z',
      });
      db.mediaUpload.update.mockResolvedValue({} as never);

      await store.set(UPLOAD_ID, upload);

      // What Postgres would hand back: the written value, through JSON.
      const written: unknown = JSON.parse(JSON.stringify(db.mediaUpload.update.mock.calls[0][0].data.tusUpload));
      db.mediaUpload.findUnique.mockResolvedValue({ tusUpload: written } as never);

      const revived = await store.get(UPLOAD_ID);

      expect(revived).toEqual(upload);
    });

    it('fails for an id with no row, since only the upload route creates rows (#62)', async () => {
      const missing = new Prisma.PrismaClientKnownRequestError('No record found', {
        code: 'P2025',
        clientVersion: 'test',
      });
      db.mediaUpload.update.mockRejectedValue(missing);

      await expect(store.set('unknown', new Upload({ id: 'unknown', size: 1, offset: 0 }))).rejects.toBe(missing);
    });
  });

  describe('delete', () => {
    it('deletes the row, which frees its slot, and succeeds when it is already gone (#62)', async () => {
      db.mediaUpload.deleteMany.mockResolvedValue({ count: 0 } as never);

      await expect(store.delete(UPLOAD_ID)).resolves.toBeUndefined();
    });

    it('keeps a row whose bytes were already stored, so the sweep can delete them (#62, #1252)', async () => {
      db.mediaUpload.deleteMany.mockResolvedValue({ count: 1 } as never);

      await store.delete(UPLOAD_ID);

      expect(db.mediaUpload.deleteMany).toHaveBeenCalledWith({ where: { id: UPLOAD_ID, targetDriverKey: null } });
    });
  });

  describe('deleteUnclaimed', () => {
    it('answers whether it deleted the row, which it does only while no finalize has claimed it (#62)', async () => {
      db.mediaUpload.deleteMany
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockResolvedValueOnce({ count: 0 } as never);

      await expect(store.deleteUnclaimed(UPLOAD_ID)).resolves.toBe(true);
      await expect(store.deleteUnclaimed(UPLOAD_ID)).resolves.toBe(false);
      expect(db.mediaUpload.deleteMany).toHaveBeenCalledWith({ where: { id: UPLOAD_ID, targetDriverKey: null } });
    });
  });

  describe('list', () => {
    it('lists the ids of the rows tus has written a record to (#62)', async () => {
      db.mediaUpload.findMany.mockResolvedValue([{ id: 'u1' }, { id: 'u2' }] as never);

      await expect(store.list()).resolves.toEqual(['u1', 'u2']);
      expect(db.mediaUpload.findMany).toHaveBeenCalledWith({
        where: { tusUpload: { not: Prisma.DbNull } },
        select: { id: true },
      });
    });
  });
});
