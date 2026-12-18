import type { MediaContribution, MediaObject, MediaUpload } from '@bge/database';
import {
  Action,
  ContributionOrigin,
  DatabaseService,
  isDatabaseUnavailableError,
  isDeadlockError,
  isPrismaDependentRecordNotFoundError,
  MediaUploadProtocol,
  Prisma,
  Reach,
  ResourceType,
} from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { AbilityService, resolveScopeSubjectId, ScopeComposer } from '@bge/permissions';
import type { QuotaSoftOverageEvent } from '@bge/quota';
import { QuotaExceededException, QuotaService } from '@bge/quota';
import type { PaginatedRows } from '@bge/shared';
import { PaginationQueryDto } from '@bge/shared';
import type { MediaConfig } from '@bge/storage';
import { MediaUrlSigner, StorageService } from '@bge/storage';
import type { StorageLocator, StoredObject } from '@boardgamesempire/storage-contract';
import {
  DriverNotRegisteredError,
  ObjectNotFoundError,
  SignatureExpiredError,
  SignatureInvalidError,
} from '@boardgamesempire/storage-contract';
import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Http } from '@status/codes';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { formatContentDisposition } from './content-disposition.util';
import { CONTRIBUTABLE_SUBJECT_TYPES, ContributeMediaDto, StreamMediaQueryDto } from './dto';
import { MediaLinkService } from './link/link.service';
import { MediaContributionService } from './media-contribution.service';
import { INLINE_SAFE_MIME_TYPES } from './media-mime.policy';
import { assertWithinStorageQuota } from './storage-quota';
import { isStorageError } from './storage-refusal';
import { matchesFileSignature, readFileHead } from './upload/file-signature';
import { readImageDimensions } from './upload/image-dimensions';
import { MediaUploadService, uploadAlreadyFinishing, uploadTooLarge } from './upload/media-upload.service';
import type { StagedFile } from './upload/staged-file';
import { UploadStaging } from './upload/upload-staging';

/**
 * The contribution a tus upload carries on its row (#62), or none. A subject
 * type the server no longer takes refuses it, as `canLink` would.
 */
function contributionOf(upload: MediaUpload): ContributeMediaDto | undefined {
  const { contributeSubjectType, contributeSubjectId, contributeCategory } = upload;
  if (contributeSubjectType === null || contributeSubjectId === null) {
    return undefined;
  }

  const subjectType = CONTRIBUTABLE_SUBJECT_TYPES.find((type) => type === contributeSubjectType);
  if (subjectType === undefined) {
    throw new BadRequestException(
      t('errors.contribution.cannot_contribute_subject', { subjectType: contributeSubjectType }),
    );
  }

  return { subjectType, subjectId: contributeSubjectId, category: contributeCategory ?? undefined };
}

@Injectable()
export class MediaObjectService {
  private readonly logger = new Logger(MediaObjectService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly ability: AbilityService,
    private readonly storage: StorageService,
    private readonly signer: MediaUrlSigner,
    private readonly config: ConfigService,
    private readonly quota: QuotaService,
    private readonly contributions: MediaContributionService,
    private readonly mediaLink: MediaLinkService,
    private readonly scopeComposer: ScopeComposer,
    private readonly uploads: MediaUploadService,
    private readonly staging: UploadStaging,
  ) {}

  /**
   * Turns a finished upload into media (#62, #1251): every upload, multipart
   * or tus, ends here, from its staged file.
   *
   * Everything that can refuse it without storing a byte runs first: the
   * actor's permission (asked again, as a tus upload's last request may come
   * long after its first), the size against what was declared, the file's
   * signature against its type (#1258), an image's dimensions, the subject of
   * a contribution and the storage quota. A refusal there drops the upload,
   * row and staged file, unless another finalize has claimed it meanwhile,
   * and rethrows.
   *
   * Then the row records where the bytes will go, before they go there, so a
   * crash after `put` leaves a locator the sweep can delete (#1252). A `put`
   * that throws stored nothing, by the `StorageDriver` contract, so there is
   * nothing to delete. The media (with its id the upload's), its contribution
   * and the row's delete commit in one transaction. Storage isn't
   * transactional, so a failed transaction deletes the stored bytes; once they
   * are gone the row is dropped too, and otherwise it keeps the locator for
   * the sweep. A tus upload stopped by an outage, of storage or the database,
   * is kept to be finished again (see `afterFailedStore`).
   *
   * `contribution` is the multipart form's. A tus upload passes none, and its
   * row's own columns are used. Passing one always yields a contribution.
   */
  finalizeUpload(
    upload: MediaUpload,
    staged: StagedFile,
    contribution: ContributeMediaDto,
  ): Promise<{ contribution: MediaContribution; media: MediaObject }>;
  finalizeUpload(
    upload: MediaUpload,
    staged: StagedFile,
    contribution?: ContributeMediaDto,
  ): Promise<{ contribution: MediaContribution | null; media: MediaObject }>;
  async finalizeUpload(
    upload: MediaUpload,
    staged: StagedFile,
    contribution?: ContributeMediaDto,
  ): Promise<{ contribution: MediaContribution | null; media: MediaObject }> {
    const { id, uploaderId } = upload;
    let dimensions: { height: number; width: number } | null;
    let dto: ContributeMediaDto | undefined;

    try {
      dto = contribution ?? contributionOf(upload);
      dimensions = await this.checkStagedUpload(upload, staged, dto);
    } catch (error) {
      await this.uploads
        .discardUnclaimed(id)
        .catch((cleanupError: unknown) =>
          logFailure(this.logger, `Refused upload ${id} could not be dropped; the sweep removes it`, cleanupError),
        );
      throw error;
    }

    const key = `users/${uploaderId}/${id}`;
    const locator = { driverSlug: this.storage.defaultWriteSlug, driverKey: key };
    await this.claimUpload(upload, locator);

    let stored: StoredObject;
    try {
      stored = await this.putStagedFile(key, staged.path, upload);
    } catch (error) {
      // Nothing was stored, so nothing is compensated: in a storage outage the
      // delete would fail too, and leave the upload claimed for good (#62).
      await this.afterFailedStore(upload, locator, true, error).catch((cleanupError: unknown) =>
        logFailure(this.logger, `Cleanup after a failed upload to ${locator.driverKey} failed`, cleanupError),
      );
      throw error;
    }

    const { result, softOverages } = await this.withByteCompensation(
      locator,
      () =>
        this.db.$transaction(async (tx) => {
          const created = await this.storeOwnedObjectWithin(tx, {
            id,
            key,
            stored,
            dimensions,
            userId: uploaderId,
            originalName: upload.originalName,
          });

          let media = created.media;
          let record: MediaContribution | null = null;
          if (dto) {
            record = await this.contributions.createContributionWithin(
              tx,
              id,
              dto,
              ContributionOrigin.DirectUpload,
              uploaderId,
            );
            // Auto-approval flips ownerId + reach in this same tx, so the create()
            // result is stale — return the post-flip row.
            media = await tx.mediaObject.findUniqueOrThrow({ where: { id } });
          }

          await tx.mediaUpload.delete({ where: { id } });

          return { result: { media, contribution: record }, softOverages: created.softOverages };
        }),
      (compensated, error) => this.afterFailedStore(upload, locator, compensated, error),
    );

    await this.staging
      .remove(id)
      .catch((error: unknown) =>
        logFailure(this.logger, `Upload ${id} became media, but its staged file stays for the sweep`, error),
      );
    this.quota.emitSoftOverages(softOverages); // post-commit: never fires for a rolled-back upload

    return result;
  }

  /**
   * Cleans up after a finalize that failed once it claimed the upload. With
   * the bytes gone the upload is dropped, which frees its slot; bytes that
   * stayed keep the row and its locator for the sweep (#1252).
   *
   * An outage is no refusal of the upload, though: a tus upload whose bytes
   * are gone keeps its row and its staged file, with the claim given back, so
   * its client can send the last part again (an empty one) once the server
   * recovers, rather than the whole file (#62). That covers storage that
   * failed, and a database that dropped the connection or deadlocked
   * mid-transaction. A refusal, such as the quota, drops it. A multipart
   * upload has no later request to finish it, so it is dropped either way.
   */
  private async afterFailedStore(
    upload: MediaUpload,
    locator: StorageLocator,
    compensated: boolean,
    error: unknown,
  ): Promise<void> {
    if (!compensated) {
      return this.staging.remove(upload.id);
    }

    const outage = isStorageError(error) || isDatabaseUnavailableError(error) || isDeadlockError(error);
    if (upload.protocol === MediaUploadProtocol.Tus && outage) {
      return this.uploads.release(upload.id, locator);
    }

    return this.uploads.discard(upload.id);
  }

  /**
   * Records where the upload's bytes will go, so a crash after `put` leaves
   * something the sweep can find (#1252). The write lands only on a row with
   * no locator yet, which makes it a claim: a second finalize of the same
   * upload (a retried last request) is refused before it can put over, then
   * compensate away, the bytes the first one stores. The refusal leaves the
   * row and the staged file alone; they belong to the finalize that claimed
   * them (#1251).
   */
  private async claimUpload(upload: MediaUpload, locator: StorageLocator): Promise<void> {
    const { count } = await this.db.mediaUpload.updateMany({
      where: { id: upload.id, uploaderId: upload.uploaderId, targetDriverKey: null },
      data: { targetDriverSlug: locator.driverSlug, targetDriverKey: locator.driverKey },
    });
    if (count === 0) {
      throw uploadAlreadyFinishing();
    }
  }

  /**
   * The checks that refuse an upload before a byte of it is stored. Returns an
   * image's dimensions, or `null` for a type that has none.
   */
  private async checkStagedUpload(
    upload: MediaUpload,
    staged: StagedFile,
    contribution: ContributeMediaDto | undefined,
  ): Promise<{ height: number; width: number } | null> {
    const { mimeType } = upload;

    const abilities = this.ability.getCurrentAbilities();
    const permitted =
      abilities.length > 0 &&
      abilities.every(
        (ability) =>
          ability.can(Action.create, ResourceType.MediaObject) &&
          (contribution === undefined || ability.can(Action.create, ResourceType.MediaContribution)),
      );
    // The route guard's question and copy, asked again: a tus upload's last
    // request may come long after its first. Coded, so a client can tell this
    // refusal apart (#1251).
    if (!permitted) {
      throw new CodedHttpException(Http.Forbidden, 'UPLOAD_FORBIDDEN', t('common.forbidden.action'));
    }

    if (staged.size > upload.declaredBytes) {
      throw uploadTooLarge(upload.declaredBytes);
    }

    if (!matchesFileSignature(await readFileHead(staged.path), mimeType)) {
      throw new CodedHttpException(
        Http.UnsupportedMediaType,
        'UPLOAD_TYPE_MISMATCH',
        t('errors.upload.type_mismatch', { mimeType }),
      );
    }

    let dimensions: { height: number; width: number } | null = null;
    if (mimeType.startsWith('image/')) {
      dimensions = await readImageDimensions(staged.path);
      if (dimensions === null) {
        throw new CodedHttpException(
          Http.UnsupportedMediaType,
          'UPLOAD_IMAGE_UNREADABLE',
          t('errors.upload.image_unreadable'),
        );
      }
    }

    if (contribution) {
      // A type that can't attach to the subject could never be approved.
      if (!this.mediaLink.canLink(mimeType, contribution.subjectType)) {
        throw new BadRequestException(
          t('errors.contribution.cannot_contribute_subject', { subjectType: contribution.subjectType }),
        );
      }

      // Asked again in the transaction, as the contribution is made; here it
      // spares storing bytes for a subject the uploader can't see.
      await this.mediaLink.assertSubjectReadable(contribution.subjectType, contribution.subjectId);
    }

    // The quota may have moved since the upload opened. The transaction
    // consumes it atomically; this only spares copying bytes it would refuse.
    await assertWithinStorageQuota(this.quota, upload.uploaderId, staged.size, this.db);

    return dimensions;
  }

  private async putStagedFile(key: string, path: string, upload: MediaUpload): Promise<StoredObject> {
    const body = createReadStream(path);

    try {
      return await this.storage.put(key, body, {
        contentType: upload.mimeType,
        originalName: upload.originalName ?? undefined,
      });
    } finally {
      body.destroy(); // a put that failed before reading to the end leaves it open
    }
  }

  /**
   * In-transaction: atomically consume storage quota for the true stored size and create the owned (Private) row.
   * Returns the created row plus any soft-overage warnings `consume()` collected — the caller MUST emit those via
   * `quota.emitSoftOverages(...)` only after this transaction commits, never inside it (a rollback would undo the write).
   */
  private async storeOwnedObjectWithin(
    tx: Prisma.TransactionClient,
    params: {
      dimensions: { height: number; width: number } | null;
      id: string;
      key: string;
      originalName: string | null;
      stored: StoredObject;
      userId: string;
    },
  ): Promise<{ media: MediaObject; softOverages: readonly QuotaSoftOverageEvent[] }> {
    const { id, key, userId, stored, dimensions, originalName } = params;

    const decision = await this.quota.consume('storage_bytes', stored.size, { userId }, tx);
    if (!decision.allowed) {
      throw new QuotaExceededException(
        // eslint-disable-next-line no-restricted-syntax -- quota metric key, not user copy; QuotaExceededException localizes its message in @bge/quota
        'storage_bytes',
        decision.scope!,
        decision.limit!,
        decision.currentUsage!,
        stored.size,
      );
    }

    const media = await tx.mediaObject.create({
      data: {
        id,
        ownerId: userId,
        uploaderId: userId,
        width: dimensions?.width ?? null,
        height: dimensions?.height ?? null,
        reach: Reach.Private,
        driverSlug: stored.driverSlug,
        driverKey: key,
        sizeBytes: stored.size,
        mimeType: stored.contentType,
        checksum: stored.checksum,
        etag: stored.etag ?? null,
        originalName: originalName ?? null,
      },
    });

    return { media, softOverages: decision.softOverages };
  }

  /**
   * Runs `fn`; if it throws, deletes the bytes it may have stored (storage
   * isn't transactional), hands `afterCompensation` whether that delete
   * succeeded, and rethrows `fn`'s error. Neither the delete nor
   * `afterCompensation` can replace that error; their failures are logged.
   */
  private async withByteCompensation<T>(
    locator: StorageLocator,
    fn: () => Promise<T>,
    afterCompensation: (compensated: boolean, error: unknown) => Promise<void>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      const compensated = await this.storage.delete(locator).then(
        () => true,
        (cleanupError: unknown) => {
          logFailure(
            this.logger,
            `Orphaned bytes at ${locator.driverSlug}/${locator.driverKey} after failed/over-quota upload; the upload sweep deletes them`,
            cleanupError,
          );
          return false;
        },
      );
      await afterCompensation(compensated, error).catch((cleanupError: unknown) =>
        logFailure(this.logger, `Cleanup after a failed upload to ${locator.driverKey} failed`, cleanupError),
      );
      throw error;
    }
  }

  async findById(id: string) {
    const media = await this.db.mediaObject.findUnique({
      // eslint-disable-next-line no-restricted-syntax -- single-row fetch by id, not a collection read
      where: { id, AND: this.ability.getCurrentResourceConditions(ResourceType.MediaObject, Action.read) },
    });

    if (!media) {
      throw new NotFoundException(t('errors.media_object.not_found', { id }));
    }

    return media;
  }

  /**
   * One page of the caller's own media objects plus the total matching count
   * for the response envelope (#372). Both statements share a REPEATABLE READ
   * snapshot, so an upload or a delete landing mid-request cannot make `total`
   * describe a set the caller was not served.
   *
   * The scope is the media the caller owns, and the ceiling only clips it
   * (#514). For an `apiKey` actor it carries the key ∩ owner floor. Before,
   * the ceiling was the answer set, so a user also listed every other user's
   * Public media and staff listed every object on the server. Media that
   * leaves the list stays readable by id for whoever could read it before.
   *
   * `resolveScopeSubjectId` refuses `plugin`, `system` and `external` actors:
   * "my media" has no meaning without a user, and the refusal must never
   * soften into an empty page. PROVISIONAL — #395.
   */
  async list(pagination: PaginationQueryDto): Promise<PaginatedRows<MediaObject>> {
    const ownerId = resolveScopeSubjectId(this.ability);
    const where = this.scopeComposer.compose(ResourceType.MediaObject, Action.read, { ownerId });

    const [rows, total] = await this.db.$transaction(
      [
        this.db.mediaObject.findMany({
          where,
          // A total order, `id` breaking ties on a shared `createdAt`. Without it
          // the database is free to return rows in any order at all, so page 2 can
          // repeat a row from page 1 and silently omit another (#230).
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: pagination.skip,
          take: pagination.pageSize,
        }),

        this.db.mediaObject.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    return { rows, total };
  }

  async createSignedUrl(id: string) {
    const media = await this.findById(id); // enforces read access
    const { signedUrlTtlSeconds } = this.config.getOrThrow<MediaConfig>('media');

    return this.storage.signedUrl({ driverSlug: media.driverSlug, driverKey: media.driverKey }, 'get', {
      ttlSeconds: signedUrlTtlSeconds,
      contentType: media.mimeType,
      bindings: { ownerId: media.ownerId },
    });
  }

  async delete(id: string) {
    const media = await this.deleteRowChecked(id);

    await this.storage
      .delete({ driverSlug: media.driverSlug, driverKey: media.driverKey })
      .catch((error) =>
        logFailure(
          this.logger,
          `Deleted row ${id} but failed to remove bytes at ${media.driverSlug}/${media.driverKey}`,
          error,
        ),
      );

    return media;
  }

  private async deleteRowChecked(id: string): Promise<MediaObject> {
    try {
      return await this.db.mediaObject.delete({
        // eslint-disable-next-line no-restricted-syntax -- single-row delete by id, not a collection read
        where: { id, AND: this.ability.getCurrentResourceConditions(ResourceType.MediaObject, Action.delete) },
      });
    } catch (error) {
      if (isPrismaDependentRecordNotFoundError(error)) {
        throw new NotFoundException(t('errors.media_object.not_found', { id }));
      }

      throw error;
    }
  }

  /**
   * Verifies a signed-URL request and returns the byte stream. Sessionless — the
   * signature is the authorization. An unknown key returns the SAME 403 as a bad
   * signature so existence isn't leaked to probes; 410 only reaches a caller who
   * presented a cryptographically-valid (i.e. previously-issued) but expired URL.
   */
  async getVerifiedStream(query: StreamMediaQueryDto) {
    const { slug, key, op, exp, sig } = query;

    const media = await this.db.mediaObject.findUnique({
      where: { driverSlug_driverKey: { driverSlug: slug, driverKey: key } },
      select: { ownerId: true, mimeType: true, originalName: true }, // hot path: only what we use
    });

    if (!media) {
      throw new ForbiddenException(t('errors.media_object.invalid_signature')); // uniform with a bad sig — no existence oracle
    }

    try {
      await this.signer.verify(
        { slug, key, op, expiresAt: Number(exp), contentType: media.mimeType, bindings: { ownerId: media.ownerId } },
        sig,
      );
    } catch (error) {
      if (error instanceof SignatureExpiredError) {
        throw new GoneException(t('errors.media_object.signed_url_expired'));
      }

      if (error instanceof SignatureInvalidError) {
        throw new ForbiddenException(t('errors.media_object.invalid_signature'));
      }

      throw error;
    }

    let body: Readable;
    try {
      ({ body } = await this.storage.get({ driverSlug: slug, driverKey: key }));
    } catch (error) {
      // The slug here is signature-bound, so this only runs for a valid URL. An
      // object whose recorded driver is no longer configured (#100) is unservable —
      // log it loud, but return the same 404 as missing bytes (no internals leaked).
      if (error instanceof DriverNotRegisteredError) {
        logFailure(this.logger, `Media ${slug}/${key} references unregistered driver '${error.slug}'`, error);
        throw new NotFoundException(t('errors.media_object.not_found_generic'));
      }

      if (error instanceof ObjectNotFoundError) {
        throw new NotFoundException(t('errors.media_object.not_found_generic'));
      }

      throw error;
    }

    const inline = INLINE_SAFE_MIME_TYPES.has(media.mimeType);
    return {
      stream: body,
      contentType: media.mimeType,
      contentDisposition: formatContentDisposition(inline ? 'inline' : 'attachment', media.originalName ?? 'download'),
    };
  }

  async publish(id: string) {
    return this.setReach(id, Reach.Public);
  }

  async unpublish(id: string) {
    return this.setReach(id, Reach.Private);
  }

  private async setReach(id: string, reach: Reach) {
    try {
      return await this.db.mediaObject.update({
        // eslint-disable-next-line no-restricted-syntax -- single-row write by id, not a collection read
        where: { id, AND: this.ability.getCurrentResourceConditions(ResourceType.MediaObject, Action.update) },
        data: { reach },
      });
    } catch (error) {
      if (isPrismaDependentRecordNotFoundError(error)) {
        throw new NotFoundException(t('errors.media_object.not_found', { id }));
      }

      throw error;
    }
  }
}
