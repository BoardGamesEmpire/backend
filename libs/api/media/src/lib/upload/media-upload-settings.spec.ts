import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, schemaColumnDefaults } from '@bge/testing';
import {
  DEFAULT_MAX_OPEN_UPLOADS_PER_USER,
  DEFAULT_MAX_UPLOAD_MEBIBYTES,
  DEFAULT_UPLOAD_IDLE_EXPIRY_HOURS,
  MediaUploadSettings,
} from './media-upload-settings';

describe('MediaUploadSettings (#62, #1251)', () => {
  let db: MockDatabaseService;
  let settings: MediaUploadSettings;

  beforeEach(() => {
    db = createMockDatabaseService();
    settings = new MediaUploadSettings(db as never);
  });

  it('falls back to the defaults when no settings row exists yet', async () => {
    db.systemSetting.findFirst.mockResolvedValue(null);

    await expect(settings.read()).resolves.toEqual({
      maxUploadBytes: 1_073_741_824n,
      maxMultipartBytes: 52_428_800n,
      maxOpenUploadsPerUser: 3,
      idleExpiryMs: 86_400_000,
    });
  });

  it('reads only the three upload columns', async () => {
    db.systemSetting.findFirst.mockResolvedValue(null);

    await settings.read();

    expect(db.systemSetting.findFirst).toHaveBeenCalledWith({
      select: { maxUploadMebibytes: true, maxOpenUploadsPerUser: true, uploadIdleExpiryHours: true },
    });
  });

  it('holds a multipart file to the setting when the setting is under the 50 MiB ceiling', async () => {
    db.systemSetting.findFirst.mockResolvedValue({
      maxUploadMebibytes: 10,
      maxOpenUploadsPerUser: 3,
      uploadIdleExpiryHours: 24,
    } as never);

    const limits = await settings.read();

    expect(limits.maxUploadBytes).toBe(10_485_760n);
    expect(limits.maxMultipartBytes).toBe(10_485_760n);
  });

  it('keeps the 50 MiB multipart ceiling when the setting is larger, since multipart buffers per request', async () => {
    db.systemSetting.findFirst.mockResolvedValue({
      maxUploadMebibytes: 2048,
      maxOpenUploadsPerUser: 3,
      uploadIdleExpiryHours: 24,
    } as never);

    const limits = await settings.read();

    expect(limits.maxUploadBytes).toBe(2_147_483_648n);
    expect(limits.maxMultipartBytes).toBe(52_428_800n);
  });

  it('reads the open-upload cap and the idle expiry from the row', async () => {
    db.systemSetting.findFirst.mockResolvedValue({
      maxUploadMebibytes: 1024,
      maxOpenUploadsPerUser: 7,
      uploadIdleExpiryHours: 2,
    } as never);

    const limits = await settings.read();

    expect(limits.maxOpenUploadsPerUser).toBe(7);
    expect(limits.idleExpiryMs).toBe(7_200_000);
  });

  // The fallbacks stand in for the columns' defaults, so they are pinned to
  // the schema: a schema change that moves one fails here rather than leaving
  // the copy behind (#1544).
  it("falls back to each column's schema default", () => {
    const defaults = schemaColumnDefaults('SystemSetting');

    expect(DEFAULT_MAX_UPLOAD_MEBIBYTES).toBe(defaults.maxUploadMebibytes);
    expect(DEFAULT_MAX_OPEN_UPLOADS_PER_USER).toBe(defaults.maxOpenUploadsPerUser);
    expect(DEFAULT_UPLOAD_IDLE_EXPIRY_HOURS).toBe(defaults.uploadIdleExpiryHours);
  });
});
