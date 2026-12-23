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
  PutCleanupError,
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
import { open } from 'node:fs/promises';
import { formatContentDisposition } from './content-disposition.util';
import { CONTRIBUTABLE_SUBJECT_TYPES, ContributeMediaDto, StreamMediaQueryDto } from './dto';
import { MediaLinkService } from './link/link.service';
import { MediaContributionService } from './media-contribution.service';
import { INLINE_SAFE_MIME_TYPES } from './media-mime.policy';
import type { StreamRangeHeaders } from './range/byte-range';
import { resolveByteRange } from './range/byte-range';
import { RangeNotSatisfiableException } from './range/range-not-satisfiable.exception';
import { assertWithinStorageQuota } from './storage-quota';
import { isStorageError } from './storage-refusal';
import { matchesFileSignature, readFileHead } from './upload/file-signature';
import { readImageDimensions } from './upload/image-dimensions';
import type { UploadClaim } from './upload/media-upload.service';
import { MediaUploadService, uploadTooLarge } from './upload/media-upload.service';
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

/**
 * Whether `error` is an outage a tus upload is kept through, to be finished
 * once the server recovers (#62): storage that failed, or a database that
 * dropped the connection or deadlocked. It refuses nothing about the upload. A
 * multipart upload has no later request to finish it, so it is never kept.
 */
function isResumable(upload: MediaUpload, error: unknown): boolean {
  return (
    upload.protocol === MediaUploadProtocol.Tus &&
    (isStorageError(error) || isDatabaseUnavailableError(error) || isDeadlockError(error))
  );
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
   * row and staged file, unless another finalize has claimed it, and rethrows.
   * An outage that kept a check from being made is no refusal, and leaves a tus
   * upload as it was (see `isResumable`).
   *
   * Then the row records where the bytes will go, before they go there, so a
   * crash after `put` leaves a locator the sweep can delete (#1252). That
   * claim is refused for an upload that has expired, and keeps it from
   * expiring while the bytes are written (`MediaUploadService.claim`). A `put`
   * that throws stored nothing, by the `StorageDriver` contract, so there is
   * nothing to delete, unless it says it couldn't clean up after itself. The media (with its id the upload's), its contribution
   * and the row's delete commit in one transaction. Storage isn't
   * transactional, so a failed transaction deletes the stored bytes; once they
   * are gone the row is dropped too, and otherwise it keeps the locator for
   * the sweep. A commit that failed may still have landed, so it is looked up
   * first: if it had, the upload is media, and that is the answer (#62). A tus
   * upload stopped by an outage, of storage or the database, is kept to be
   * finished again (see `afterFailedStore`).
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
      if (!isResumable(upload, error)) {
        await this.uploads
          .abandon(id)
          .catch((cleanupError: unknown) =>
            logFailure(this.logger, `Refused upload ${id} could not be dropped; the sweep removes it`, cleanupError),
          );
      }

      throw error;
    }

    const key = `users/${uploaderId}/${id}`;
    const locator = { driverSlug: this.storage.defaultWriteSlug, driverKey: key };
    const claim = await this.uploads.claim(upload, locator);

    let stored: StoredObject;
    try {
      stored = await this.putStagedFile(key, staged.path, upload);
    } catch (error) {
      // Nothing was stored, so nothing is compensated: in a storage outage the
      // delete would fail too, and leave the upload claimed for good (#62). A
      // driver that couldn't remove what it wrote says so, and the row then
      // keeps the locator for the sweep (#1252).
      const bytesRemain = error instanceof PutCleanupError;
      const failure = bytesRemain ? error.cause : error;
      if (bytesRemain) {
        logFailure(this.logger, `${error.message}; the upload sweep deletes them`, failure);
      }

      await this.afterFailedStore(upload, claim, !bytesRemain, failure).catch((cleanupError: unknown) =>
        logFailure(this.logger, `Cleanup after a failed upload to ${locator.driverKey} failed`, cleanupError),
      );
      throw failure;
    }

    // What the transaction answers, known before its commit is asked for.
    let finished:
      | {
          readonly result: { contribution: MediaContribution | null; media: MediaObject };
          readonly softOverages: readonly QuotaSoftOverageEvent[];
        }
      | undefined;

    const { result, softOverages } = await this.withByteCompensation(
      locator,
      () =>
        this.db.$transaction(async (tx) => {
          // An open of this uploader's that reads open uploads, then stored
          // usage, must not see this upload in both (#1251).
          await this.uploads.lockUploaderWithin(tx, uploaderId);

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

          await this.uploads.completeWithin(tx, id);

          finished = { result: { media, contribution: record }, softOverages: created.softOverages };

          return finished;
        }),
      async () => (finished && (await this.becameMedia(upload)) ? finished : undefined),
      (compensated, error) => this.afterFailedStore(upload, claim, compensated, error),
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
   * stayed keep the row and its locator for the sweep (#1252). They stay when
   * they couldn't be deleted, or when it isn't known whether the upload became
   * media.
   *
   * An outage is no refusal of the upload, though: a tus upload whose bytes
   * are gone keeps its row and its staged file, with the claim given back, so
   * its client can send the last part again (an empty one) once the server
   * recovers, rather than the whole file (#62). A database still down fails
   * the release too, which then waits for that last part
   * (`MediaUploadService.releaseOwed`). A refusal, such as the quota, drops the
   * upload, and so does any failure of a multipart one (see `isResumable`).
   */
  private async afterFailedStore(
    upload: MediaUpload,
    claim: UploadClaim,
    compensated: boolean,
    error: unknown,
  ): Promise<void> {
    if (!compensated) {
      return this.staging.remove(upload.id);
    }

    if (isResumable(upload, error)) {
      return this.uploads.release(upload.id, claim);
    }

    return this.uploads.discard(upload.id);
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

  /**
   * Stores the staged file's bytes. The file is opened before the driver is
   * called: a stream that opens its own file emits 'error' when it can't, and a
   * driver still doing other work has no listener on it yet, which would end
   * the process (#1251).
   */
  private async putStagedFile(key: string, path: string, upload: MediaUpload): Promise<StoredObject> {
    const body = (await open(path, 'r')).createReadStream();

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
   * Whether an upload's media was committed, asked when the answer to the
   * commit was lost (#62). It waits for the uploader's lock, which that
   * transaction holds to its end, so it never asks while the commit is still on
   * its way. The media has the upload's id.
   */
  private async becameMedia({ id, uploaderId }: MediaUpload): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      await this.uploads.lockUploaderWithin(tx, uploaderId);
      const media = await tx.mediaObject.findUnique({ where: { id }, select: { id: true } });

      return media !== null;
    });
  }

  /**
   * Runs `fn`; if it throws, deletes the bytes stored for it (storage isn't
   * transactional), hands `afterCompensation` whether that delete succeeded,
   * and rethrows `fn`'s error. Neither the delete nor `afterCompensation` can
   * replace that error; their failures are logged.
   *
   * `landed` is asked first whether `fn` took effect despite its error, and
   * answers its result if so, which is then returned: the bytes are in use. If
   * it can't tell, they are kept, as bytes that couldn't be deleted are.
   */
  private async withByteCompensation<T>(
    locator: StorageLocator,
    fn: () => Promise<T>,
    landed: () => Promise<T | undefined>,
    afterCompensation: (compensated: boolean, error: unknown) => Promise<void>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      let known = true;
      const result = await landed().catch((lookupError: unknown) => {
        known = false;
        logFailure(
          this.logger,
          `Whether the upload to ${locator.driverSlug}/${locator.driverKey} was committed is unknown; its bytes stay, for its media or the upload sweep`,
          lookupError,
        );

        return undefined;
      });
      if (result !== undefined) {
        logFailure(this.logger, `The upload to ${locator.driverKey} was committed, though its commit failed`, error);
        return result;
      }

      const compensated = known && (await this.deleteOrphan(locator));
      await afterCompensation(compensated, error).catch((cleanupError: unknown) =>
        logFailure(this.logger, `Cleanup after a failed upload to ${locator.driverKey} failed`, cleanupError),
      );
      throw error;
    }
  }

  /** Deletes the bytes of an upload that failed, and answers whether it could. */
  private async deleteOrphan(locator: StorageLocator): Promise<boolean> {
    return this.storage.delete(locator).then(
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
   *
   * Answers `Range` (#62): the stored checksum is the strong entity tag, a single
   * satisfiable range reads only those bytes, and one outside the file is a 416
   * that carries the size. The signature is checked first, so an unsigned probe
   * never learns a size from a 416.
   */
  async getVerifiedStream(query: StreamMediaQueryDto, headers: StreamRangeHeaders = {}) {
    const { slug, key, op, exp, sig } = query;

    const media = await this.db.mediaObject.findUnique({
      where: { driverSlug_driverKey: { driverSlug: slug, driverKey: key } },
      select: { ownerId: true, mimeType: true, originalName: true, sizeBytes: true, checksum: true }, // hot path: only what we use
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

    // A row's size is whole bytes well inside a double's exact range, as `Content-Length` needs.
    const size = Number(media.sizeBytes);
    const etag = `"${media.checksum}"`;
    const locator: StorageLocator = { driverSlug: slug, driverKey: key };
    const outcome = resolveByteRange(headers.range, headers.ifRange, size, etag);
    if (outcome.kind === 'unsatisfiable') {
      // A 416 tells the client the file is whole and only the offset is wrong,
      // so it is sent only for bytes that are there to serve; missing bytes
      // answer 404, as a request without a range does (#62).
      const metadata = await this.readStored(locator, () => this.storage.head(locator));
      this.assertStoredSize(locator, metadata.size, media.sizeBytes);
      throw new RangeNotSatisfiableException(size);
    }

    const range = outcome.kind === 'partial' ? outcome.range : undefined;
    const { body, metadata } = await this.readStored(locator, () =>
      this.storage.get(locator, range ? { range } : undefined),
    );

    try {
      this.assertStoredSize(locator, metadata.size, media.sizeBytes);
    } catch (error) {
      // The file opens after `get` returns, so one removed in between errors
      // after this; an `error` event with no listener would end the process (#62).
      body.on('error', () => undefined);
      body.destroy();
      throw error;
    }

    const inline = INLINE_SAFE_MIME_TYPES.has(media.mimeType);
    return {
      stream: body,
      contentType: media.mimeType,
      contentDisposition: formatContentDisposition(inline ? 'inline' : 'attachment', media.originalName ?? 'download'),
      size,
      etag,
      range,
    };
  }

  async publish(id: string) {
    return this.setReach(id, Reach.Public);
  }

  async unpublish(id: string) {
    return this.setReach(id, Reach.Private);
  }

  /**
   * Runs a read of a signed media object's bytes. The slug is signature-bound,
   * so this only runs for a valid URL. Missing bytes, and an object whose
   * recorded driver is no longer configured (#100), are both unservable: the
   * second is logged loud, and both answer the same 404 (no internals leaked).
   */
  private async readStored<T>(locator: StorageLocator, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof DriverNotRegisteredError) {
        logFailure(
          this.logger,
          `Media ${locator.driverSlug}/${locator.driverKey} references unregistered driver '${error.slug}'`,
          error,
        );
        throw new NotFoundException(t('errors.media_object.not_found_generic'));
      }

      if (error instanceof ObjectNotFoundError) {
        throw new NotFoundException(t('errors.media_object.not_found_generic'));
      }

      throw error;
    }
  }

  /**
   * The route sends `Content-Length` and `Content-Range` from the row. Bytes
   * that are shorter than the row says (truncated on disk after the row was
   * written) would leave the client waiting for the rest, so the media is
   * unservable, as missing bytes are (#62).
   */
  private assertStoredSize(locator: StorageLocator, stored: bigint, recorded: bigint): void {
    if (stored !== recorded) {
      this.logger.error(
        `Media ${locator.driverSlug}/${locator.driverKey} holds ${stored} bytes but its row records ${recorded}; refusing to serve it`,
      );
      throw new NotFoundException(t('errors.media_object.not_found_generic'));
    }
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
