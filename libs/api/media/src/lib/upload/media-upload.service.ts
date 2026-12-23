import type { MediaUpload, Prisma } from '@bge/database';
import { DatabaseService, MediaUploadProtocol } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { AbilityService } from '@bge/permissions';
import { QuotaService } from '@bge/quota';
import type { StorageLocator } from '@boardgamesempire/storage-contract';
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

/** One finalize's hold on an upload (#62). */
export interface UploadClaim {
  /** When the upload expires, the claim with it, unless it is finished or given back first. */
  readonly expiresAt: Date;

  /** What tells this claim from every other: each finalize of an upload names the same locator. */
  readonly id: string;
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
 * The answer for an upload that isn't there, or isn't the caller's: the two
 * read the same, so an id tells a caller nothing (#62, #1251).
 */
export const uploadNotFound = (): CodedHttpException =>
  new CodedHttpException(Http.NotFound, 'UPLOAD_NOT_FOUND', t('errors.upload.not_found'));

/**
 * The answer for an upload a finalize has claimed: its bytes are on their way
 * into storage, so it can't be sent to, finished again or cancelled (#62, #1251).
 */
export const uploadAlreadyFinishing = (): CodedHttpException =>
  new CodedHttpException(Http.Conflict, 'UPLOAD_ALREADY_FINISHING', t('errors.upload.already_finishing'));

/**
 * Uploads in progress (#62, #1251): each one a `MediaUpload` row and a staged
 * file. Opening one checks everything that can be checked before a byte is
 * read, so a refused upload costs the server nothing.
 */
@Injectable()
export class MediaUploadService {
  /**
   * The claims that are still to be given back, by id, with when each expires:
   * their release failed, or the claim itself did, most often in the database
   * outage that stopped their finalize (#62). Each id names one claim of one
   * finalize, so nothing here can free another's. Kept in memory, as the
   * database can't be told: every request of a tus upload reaches the same api
   * process anyway. A restart forgets them, and such an upload then stays
   * claimed until it expires, as after a crash.
   */
  private readonly owedReleases = new Map<string, Date>();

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

    return this.db.$transaction(async (tx) => {
      await this.lockUploaderWithin(tx, uploaderId);
      const now = new Date(); // after the wait for the lock, during which an upload may expire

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

      // Stored usage only. The lock above keeps this uploader's other opens
      // from passing meanwhile, and a finalize from moving an upload's bytes
      // from open to stored between the two reads, which would count them
      // twice.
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

  /**
   * Takes the lock on `uploaderId`'s uploads, held to the end of `tx` (#1251).
   * Opening an upload takes it, and so does the transaction that turns one into
   * media. `hashtextextended` gives the bigint the lock takes; a collision only
   * serializes two uploaders.
   */
  async lockUploaderWithin(tx: Prisma.TransactionClient, uploaderId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-upload:${uploaderId}`}::text, 0))`;
  }

  /**
   * Records where the upload's bytes will go, so a crash after `put` leaves
   * something the sweep can find (#1252). The write lands only on a row with
   * no locator yet, which makes it a claim: a second finalize of the same
   * upload (a retried last request) is refused before it can put over, then
   * compensate away, the bytes the first one stores. The refusal leaves the
   * row and the staged file alone; they belong to the finalize that claimed
   * them (#1251).
   *
   * An upload that has expired can't be claimed, even if an earlier finalize
   * claimed it: it is the sweep's from then on. A claim keeps the upload for
   * one more idle window, so the sweep can't take the row, or delete the bytes
   * it names, while its finalize is still writing them.
   *
   * Answers the claim, which `release` takes (#62).
   */
  async claim(upload: MediaUpload, locator: StorageLocator): Promise<UploadClaim> {
    const { idleExpiryMs } = await this.settings.read();
    const now = new Date();
    const claim: UploadClaim = { id: createId(), expiresAt: new Date(now.getTime() + idleExpiryMs) };

    const { count } = await this.db.mediaUpload
      .updateMany({
        where: { id: upload.id, uploaderId: upload.uploaderId, targetDriverKey: null, expiresAt: { gt: now } },
        data: {
          targetDriverSlug: locator.driverSlug,
          targetDriverKey: locator.driverKey,
          claimId: claim.id,
          expiresAt: claim.expiresAt,
        },
      })
      .catch((error: unknown) => {
        // The claim may have landed with only its answer lost. Nothing is put
        // under it, so a tus upload's next request gives it back (#62).
        if (upload.protocol === MediaUploadProtocol.Tus) {
          this.oweRelease(claim);
        }

        throw error;
      });
    if (count > 0) {
      return claim;
    }

    const current = await this.db.mediaUpload.findUnique({
      where: { id: upload.id },
      select: { targetDriverKey: true, expiresAt: true },
    });
    if (current !== null && current.targetDriverKey !== null && current.expiresAt > now) {
      throw uploadAlreadyFinishing();
    }

    throw uploadNotFound();
  }

  /**
   * Deletes the row of an upload that is becoming media, in the transaction
   * that commits the media. An upload that expired while its bytes were
   * written is refused, even if its row is still there: the sweep may have
   * started deleting those bytes, and storage can't call that back when the
   * sweep's own transaction fails (#1252).
   */
  async completeWithin(tx: Prisma.TransactionClient, id: string): Promise<void> {
    const { count } = await tx.mediaUpload.deleteMany({ where: { id, expiresAt: { gt: new Date() } } });
    if (count === 0) {
      throw uploadNotFound();
    }
  }

  /**
   * Keeps an upload open for another idle window from now, and returns its new
   * expiry, or `null` when it is gone or has expired. An expired one is never
   * revived: another upload may have its slot by now, and the sweep may be
   * deleting it (#62).
   */
  async touch(id: string): Promise<Date | null> {
    const { idleExpiryMs } = await this.settings.read();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + idleExpiryMs);

    const { count } = await this.db.mediaUpload.updateMany({
      where: { id, expiresAt: { gt: now } },
      data: { expiresAt },
    });

    return count > 0 ? expiresAt : null;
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
      throw uploadNotFound();
    }

    return upload;
  }

  /** Drops an upload: its row, which frees its slot, and its staged file. Either may already be gone. */
  async discard(id: string): Promise<void> {
    await this.db.mediaUpload.deleteMany({ where: { id } });
    await this.staging.remove(id);
  }

  /**
   * Gives back a finalize's claim on an upload whose bytes didn't stay stored,
   * keeping the row and its staged file, so the upload can be finished again
   * (#62). Only `claim` is released, never a later one. A release that fails
   * is owed, for `releaseOwed` to make later.
   */
  async release(id: string, claim: UploadClaim): Promise<void> {
    try {
      await this.clearClaim(id, claim.id);
    } catch (error) {
      this.oweRelease(claim);
      throw error;
    }
  }

  /**
   * Gives back the claim `upload` was read with, if its release is still
   * owed, and answers whether it did (#62). If not, a finalize in progress
   * holds the upload, or has claimed it since it was read. It rejects while the
   * database is still down, and the release stays owed.
   */
  async releaseOwed({ id, claimId }: Pick<MediaUpload, 'claimId' | 'id'>): Promise<boolean> {
    if (claimId === null || !this.owedReleases.has(claimId)) {
      return false;
    }

    const released = await this.clearClaim(id, claimId);
    this.owedReleases.delete(claimId);

    return released;
  }

  /**
   * Remembers a claim that is still to be given back. Forgets those that have
   * expired, which nothing else would when their client never came back: an
   * expired upload is the sweep's, and no request reaches it (#62).
   */
  private oweRelease(claim: UploadClaim): void {
    const now = new Date();
    for (const [id, expiresAt] of this.owedReleases) {
      if (expiresAt <= now) {
        this.owedReleases.delete(id);
      }
    }

    this.owedReleases.set(claim.id, claim.expiresAt);
  }

  /** Clears the claim `claimId` off the upload, and answers whether the upload still had it. */
  private async clearClaim(id: string, claimId: string): Promise<boolean> {
    const { count } = await this.db.mediaUpload.updateMany({
      where: { id, claimId },
      data: { targetDriverSlug: null, targetDriverKey: null, claimId: null },
    });

    return count > 0;
  }

  /**
   * Drops an upload that was refused, or whose request ended without
   * finishing it, unless a finalize has claimed it: a row that records where
   * its bytes go stays, with its staged file, for the finalize that claimed it
   * or, once it expires, the sweep (#1251, #1252). The staged file goes only
   * with the row, so a refusal never pulls it from under a finalize still
   * reading it.
   */
  async abandon(id: string): Promise<void> {
    const { count } = await this.db.mediaUpload.deleteMany({ where: { id, targetDriverKey: null } });
    if (count > 0) {
      await this.staging.remove(id);
    }
  }
}
