import { DatabaseService } from '@bge/database';
import { Injectable } from '@nestjs/common';
import { MAX_MULTIPART_UPLOAD_BYTES } from '../media-mime.policy';

// What an upload may be when the server has no settings row yet (#62, #1251).
// Each stands in for its `SystemSetting` column default; once the row exists its
// column decides.
export const DEFAULT_MAX_UPLOAD_MEBIBYTES = 1024;
export const DEFAULT_MAX_OPEN_UPLOADS_PER_USER = 3;
export const DEFAULT_UPLOAD_IDLE_EXPIRY_HOURS = 24;

const BYTES_PER_MEBIBYTE = 1024n * 1024n;
const MS_PER_HOUR = 60 * 60 * 1000;

export interface MediaUploadLimits {
  /** How long an upload may sit without a byte arriving before it expires. */
  readonly idleExpiryMs: number;

  /** The largest file one multipart request may carry: the setting, or 50 MiB if that is less. */
  readonly maxMultipartBytes: bigint;

  /** How many uploads one user may have in progress at once. */
  readonly maxOpenUploadsPerUser: number;

  /** The largest file one upload may carry, from `maxUploadMebibytes`. */
  readonly maxUploadBytes: bigint;
}

/**
 * Reads the upload limits (#62, #1251). The settings are read on every call and
 * never cached, so an admin's change applies to the next upload.
 */
@Injectable()
export class MediaUploadSettings {
  constructor(private readonly db: DatabaseService) {}

  async read(): Promise<MediaUploadLimits> {
    const settings = await this.db.systemSetting.findFirst({
      select: { maxUploadMebibytes: true, maxOpenUploadsPerUser: true, uploadIdleExpiryHours: true },
    });

    const maxUploadBytes = BigInt(settings?.maxUploadMebibytes ?? DEFAULT_MAX_UPLOAD_MEBIBYTES) * BYTES_PER_MEBIBYTE;
    const multipartCeiling = BigInt(MAX_MULTIPART_UPLOAD_BYTES);

    return {
      maxUploadBytes,
      maxMultipartBytes: maxUploadBytes < multipartCeiling ? maxUploadBytes : multipartCeiling,
      maxOpenUploadsPerUser: settings?.maxOpenUploadsPerUser ?? DEFAULT_MAX_OPEN_UPLOADS_PER_USER,
      idleExpiryMs: (settings?.uploadIdleExpiryHours ?? DEFAULT_UPLOAD_IDLE_EXPIRY_HOURS) * MS_PER_HOUR,
    };
  }
}
