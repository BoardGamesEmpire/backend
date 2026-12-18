import type { MediaUpload } from '@bge/database';
import { DatabaseService, MediaUploadProtocol } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { AbilityService } from '@bge/permissions';
import { QuotaService } from '@bge/quota';
import { BadRequestException, Injectable, UnsupportedMediaTypeException } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import { Http } from '@status/codes';
import type { ContributeMediaDto } from '../dto';
import { MediaLinkService } from '../link/link.service';
import { ALLOWED_UPLOAD_MIME_TYPES } from '../media-mime.policy';
import { assertWithinStorageQuota } from '../storage-quota';
import { MediaUploadSettings } from './media-upload-settings';
import { UploadStaging } from './upload-staging';

export interface OpenUploadParams {
  /** What the finished upload is contributed to. Set by tus only: multipart passes its DTO to finalize. */
  readonly contribution?: ContributeMediaDto;

  /** The size the client says the file is. The finished file may not be larger. */
  readonly declaredBytes: bigint;

  readonly mimeType: string;
  readonly originalName: string | null;
  readonly protocol: MediaUploadProtocol;
}

/**
 * A refusal of a file over `limit` bytes, the same for every upload path
 * (#1251). `cause` keeps the error that noticed it, such as multer's, for logs.
 */
export const uploadTooLarge = (limit: bigint, cause?: unknown): CodedHttpException =>
  new CodedHttpException(
    Http.PayloadTooLarge,
    'UPLOAD_TOO_LARGE',
    t('errors.upload.too_large', { maxBytes: Number(limit) }),
    { cause },
  );

/**
 * Uploads in progress (#62, #1251): each one a `MediaUpload` row and a staged
 * file. Opening one checks everything that can be checked before a byte is
 * read, so a refused upload costs the server nothing.
 */
@Injectable()
export class MediaUploadService {
  constructor(
    private readonly db: DatabaseService,
    private readonly ability: AbilityService,
    private readonly quota: QuotaService,
    private readonly settings: MediaUploadSettings,
    private readonly mediaLink: MediaLinkService,
    private readonly staging: UploadStaging,
  ) {}

  /**
   * Opens an upload for the acting user, refusing it before any byte is read
   * when its type, size, subject, the uploader's open uploads or their storage
   * quota rule it out (#1251).
   *
   * The count of open uploads and the quota check run under a lock on the
   * uploader, so two opens at the cap edge can't both pass: the second waits
   * for the first's row and counts it. The bytes of every upload still in
   * progress count toward the quota, as if they were already stored.
   */
  async open(params: OpenUploadParams): Promise<MediaUpload> {
    const { protocol, declaredBytes, mimeType, originalName, contribution } = params;

    if (!ALLOWED_UPLOAD_MIME_TYPES.has(mimeType)) {
      throw new UnsupportedMediaTypeException(t('errors.media_object.unsupported_type', { mimeType }));
    }

    const limits = await this.settings.read();
    const ceiling = protocol === MediaUploadProtocol.Multipart ? limits.maxMultipartBytes : limits.maxUploadBytes;
    if (declaredBytes > ceiling) {
      throw uploadTooLarge(ceiling);
    }

    if (contribution) {
      // A type that can't attach to the subject could never be approved.
      if (!this.mediaLink.canLink(mimeType, contribution.subjectType)) {
        throw new BadRequestException(
          t('errors.contribution.cannot_contribute_subject', { subjectType: contribution.subjectType }),
        );
      }

      // A subject the uploader can't see, or that doesn't exist, is refused
      // now rather than once every byte has arrived. Finalize asks again.
      await this.mediaLink.assertSubjectReadable(contribution.subjectType, contribution.subjectId);
    }

    const uploaderId = this.ability.getActingUserId();
    const now = new Date();

    return this.db.$transaction(async (tx) => {
      // Held to the end of the transaction. `hashtextextended` gives the
      // bigint the lock takes; a collision only serializes two uploaders.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-upload:${uploaderId}`}::text, 0))`;

      const open = await tx.mediaUpload.aggregate({
        where: { uploaderId, expiresAt: { gt: now } },
        _count: { _all: true },
        _sum: { declaredBytes: true },
      });

      if (open._count._all >= limits.maxOpenUploadsPerUser) {
        throw new CodedHttpException(
          Http.Conflict,
          'UPLOAD_TOO_MANY_OPEN',
          t('errors.upload.too_many_open', { max: limits.maxOpenUploadsPerUser }),
        );
      }

      // Stored usage only, read outside the transaction; the lock above
      // already keeps this uploader's other opens from passing meanwhile.
      await assertWithinStorageQuota(this.quota, uploaderId, declaredBytes + (open._sum.declaredBytes ?? 0n), tx);

      return tx.mediaUpload.create({
        data: {
          id: createId(),
          uploaderId,
          protocol,
          declaredBytes,
          mimeType,
          originalName,
          contributeSubjectType: contribution?.subjectType ?? null,
          contributeSubjectId: contribution?.subjectId ?? null,
          contributeCategory: contribution?.category ?? null,
          expiresAt: new Date(now.getTime() + limits.idleExpiryMs),
        },
      });
    });
  }

  /** Keeps an upload open for another idle window from now, and returns its new expiry. */
  async touch(id: string): Promise<Date> {
    const { idleExpiryMs } = await this.settings.read();
    const expiresAt = new Date(Date.now() + idleExpiryMs);

    await this.db.mediaUpload.update({ where: { id }, data: { expiresAt } });

    return expiresAt;
  }

  /**
   * The acting user's upload `id`. Another user's answers as a missing one
   * does, so an id tells a caller nothing about uploads that are not theirs.
   */
  async findOwn(id: string): Promise<MediaUpload> {
    const upload = await this.db.mediaUpload.findFirst({
      where: { id, uploaderId: this.ability.getActingUserId() },
    });

    if (!upload) {
      throw new CodedHttpException(Http.NotFound, 'UPLOAD_NOT_FOUND', t('errors.upload.not_found'));
    }

    return upload;
  }

  /** Drops an upload: its row, which frees its slot, and its staged file. Either may already be gone. */
  async discard(id: string): Promise<void> {
    await this.db.mediaUpload.deleteMany({ where: { id } });
    await this.staging.remove(id);
  }

  /**
   * Drops an upload whose request ended without finishing it, unless bytes
   * were already stored for it: a row that records where its bytes went
   * stays, so the sweep deletes them when it expires (#1252). Its staged file
   * goes either way.
   */
  async abandon(id: string): Promise<void> {
    await this.db.mediaUpload.deleteMany({ where: { id, targetDriverKey: null } });
    await this.staging.remove(id);
  }
}
