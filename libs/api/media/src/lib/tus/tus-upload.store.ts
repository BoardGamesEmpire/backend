import { DatabaseService, Prisma } from '@bge/database';
import { Injectable } from '@nestjs/common';
import type { KvStore } from '@tus/utils';
import { Upload } from '@tus/utils';
import { z } from 'zod';

/** The record tus keeps of an upload, as `Upload` serializes to JSON. */
const tusRecord = z.object({
  id: z.string(),
  size: z.number().optional(),
  offset: z.number(),
  metadata: z.record(z.string(), z.string().nullable()).optional(),
  creation_date: z.string().optional(),
  storage: z.object({ type: z.string(), path: z.string(), bucket: z.string().optional() }).optional(),
});

type TusRecord = z.infer<typeof tusRecord>;

/** `upload` as JSON, leaving out what it doesn't have, which JSON can't hold. */
function toRecord(upload: Upload): Prisma.InputJsonObject {
  const record: TusRecord = {
    id: upload.id,
    offset: upload.offset,
    ...(upload.size === undefined ? {} : { size: upload.size }),
    ...(upload.metadata === undefined ? {} : { metadata: upload.metadata }),
    ...(upload.creation_date === undefined ? {} : { creation_date: upload.creation_date }),
    ...(upload.storage === undefined ? {} : { storage: upload.storage }),
  };

  return record;
}

/**
 * tus's record of each upload (size, offset, metadata), kept on the upload's
 * own `MediaUpload` row (#62). The row stays the one account of an upload in
 * progress: nothing is written beside the staged file, so the worker's upload
 * sweep removes everything an upload leaves when it removes the row and the
 * file.
 */
@Injectable()
export class TusUploadStore implements KvStore<Upload> {
  constructor(private readonly db: DatabaseService) {}

  /** The upload's record, or `undefined` when it has no row or tus hasn't written one, which tus answers 404. */
  async get(id: string): Promise<Upload | undefined> {
    const row = await this.db.mediaUpload.findUnique({ where: { id }, select: { tusUpload: true } });
    const parsed = tusRecord.safeParse(row?.tusUpload);

    return parsed.success ? new Upload(parsed.data) : undefined;
  }

  /** Writes the record to the upload's row. Only the upload route creates rows, so a missing one fails. */
  async set(id: string, upload: Upload): Promise<void> {
    await this.db.mediaUpload.update({ where: { id }, data: { tusUpload: toRecord(upload) } });
  }

  /**
   * Deletes the upload's row, which frees its slot. A row that records where
   * its bytes were stored stays, so the sweep deletes them when it expires
   * (#1252).
   */
  async delete(id: string): Promise<void> {
    await this.deleteUnclaimed(id);
  }

  /** Deletes the upload's row unless a finalize has claimed it, and answers whether it did (#62, #1252). */
  async deleteUnclaimed(id: string): Promise<boolean> {
    const { count } = await this.db.mediaUpload.deleteMany({ where: { id, targetDriverKey: null } });

    return count > 0;
  }

  async list(): Promise<string[]> {
    const rows = await this.db.mediaUpload.findMany({
      where: { tusUpload: { not: Prisma.DbNull } },
      select: { id: true },
    });

    return rows.map(({ id }) => id);
  }
}
