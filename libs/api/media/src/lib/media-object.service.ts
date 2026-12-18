import type { MediaObject } from '@bge/database';
import {
  Action,
  ContributionOrigin,
  DatabaseService,
  isPrismaDependentRecordNotFoundError,
  Prisma,
  Reach,
  ResourceType,
} from '@bge/database';
import { t } from '@bge/i18n';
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
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createId } from '@paralleldrive/cuid2';
import { imageSize } from 'image-size';
import { Readable } from 'node:stream';
import { formatContentDisposition } from './content-disposition.util';
import { ContributeMediaDto, StreamMediaQueryDto, UploadedMediaFile } from './dto';
import { MediaLinkService } from './link/link.service';
import { MediaContributionService } from './media-contribution.service';
import { ALLOWED_UPLOAD_MIME_TYPES, INLINE_SAFE_MIME_TYPES } from './media-mime.policy';
import type { StreamRangeHeaders } from './range/byte-range';
import { resolveByteRange } from './range/byte-range';
import { RangeNotSatisfiableException } from './range/range-not-satisfiable.exception';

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
  ) {}

  async upload(file: UploadedMediaFile) {
    if (!ALLOWED_UPLOAD_MIME_TYPES.has(file.mimetype)) {
      throw new UnsupportedMediaTypeException(t('errors.media_object.unsupported_type', { mimeType: file.mimetype }));
    }

    const userId = this.ability.getActingUserId();
    await this.assertWithinStorageQuota(userId, BigInt(file.buffer.byteLength)); // early, non-atomic guard

    const prepared = await this.writeBytes(file, userId);
    const { media, softOverages } = await this.withByteCompensation(
      { driverSlug: prepared.stored.driverSlug, driverKey: prepared.key },
      () =>
        this.db.$transaction((tx) =>
          this.storeOwnedObjectWithin(tx, { ...prepared, userId, originalName: file.originalname ?? null }),
        ),
    );
    this.quota.emitSoftOverages(softOverages); // post-commit: never fires for a rolled-back upload
    return media;
  }

  /**
   * Upload new bytes AND contribute them in one operation (ContributionOrigin.DirectUpload —
   * media the user uploads solely to give away; swept on reject after the reclaim window).
   * The object create, quota consume, and contribution all commit in a single transaction;
   * the bytes are compensated on any rollback.
   */
  async uploadAndContribute(file: UploadedMediaFile, dto: ContributeMediaDto) {
    if (!ALLOWED_UPLOAD_MIME_TYPES.has(file.mimetype)) {
      throw new UnsupportedMediaTypeException(t('errors.media_object.unsupported_type', { mimeType: file.mimetype }));
    }

    // Fail fast before writing bytes: a type that can't link to the subject can never be approved.
    if (!this.mediaLink.canLink(file.mimetype, dto.subjectType)) {
      throw new BadRequestException(
        t('errors.contribution.cannot_contribute_subject', { subjectType: dto.subjectType }),
      );
    }

    const userId = this.ability.getActingUserId();
    await this.assertWithinStorageQuota(userId, BigInt(file.buffer.byteLength));

    const prepared = await this.writeBytes(file, userId);
    const { result, softOverages } = await this.withByteCompensation(
      { driverSlug: prepared.stored.driverSlug, driverKey: prepared.key },
      () =>
        this.db.$transaction(async (tx) => {
          const stored = await this.storeOwnedObjectWithin(tx, {
            ...prepared,
            userId,
            originalName: file.originalname ?? null,
          });
          const contribution = await this.contributions.createContributionWithin(
            tx,
            stored.media.id,
            dto,
            ContributionOrigin.DirectUpload,
            userId,
          );
          // Auto-approval flips ownerId + reach in this same tx, so the create()
          // result is stale — return the post-flip row.
          const media = await tx.mediaObject.findUniqueOrThrow({ where: { id: stored.media.id } });
          return { result: { media, contribution }, softOverages: stored.softOverages };
        }),
    );
    this.quota.emitSoftOverages(softOverages); // post-commit: never fires for a rolled-back upload
    return result;
  }

  /** Pre-transaction: allocate id/key, write bytes, probe dimensions. Caller compensates on later failure. */
  private async writeBytes(
    file: UploadedMediaFile,
    userId: string,
  ): Promise<{ dimensions: { height: number; width: number } | null; id: string; key: string; stored: StoredObject }> {
    const id = createId();
    const key = `users/${userId}/${id}`;
    const stored = await this.storage.put(key, file.buffer, {
      contentType: file.mimetype,
      originalName: file.originalname,
    });
    return { id, key, stored, dimensions: this.probeImageDimensions(file) };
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
   * Runs `fn`; if it throws, compensates the orphaned bytes (storage isn't transactional) and rethrows.
   */
  private async withByteCompensation<T>(locator: StorageLocator, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      await this.storage
        .delete(locator)
        .catch((cleanupError: unknown) =>
          logFailure(
            this.logger,
            `Orphaned bytes at ${locator.driverSlug}/${locator.driverKey} after failed/over-quota upload; manual cleanup needed`,
            cleanupError,
          ),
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
    const outcome = resolveByteRange(headers.range, headers.ifRange, size, etag);
    if (outcome.kind === 'unsatisfiable') {
      throw new RangeNotSatisfiableException(size);
    }

    const range = outcome.kind === 'partial' ? outcome.range : undefined;

    let body: Readable;
    let metadata: StoredObject;
    try {
      ({ body, metadata } = await this.storage.get(
        { driverSlug: slug, driverKey: key },
        range ? { range } : undefined,
      ));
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

    // The route sends `Content-Length` from the row. Bytes that are shorter than
    // the row says (truncated on disk after the row was written) would leave the
    // client waiting for the rest, so the media is unservable, as missing bytes are (#62).
    if (metadata.size !== media.sizeBytes) {
      body.destroy();
      this.logger.error(
        `Media ${slug}/${key} holds ${metadata.size} bytes but its row records ${media.sizeBytes}; refusing to serve it`,
      );
      throw new NotFoundException(t('errors.media_object.not_found_generic'));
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

  /**
   * Charges the acting user (= owner) for the incoming bytes. Soft-overage caps
   * are honored inside QuotaService (they allow + emit an event); only a hard
   * cap blocks here.
   */
  private async assertWithinStorageQuota(userId: string, amount: bigint): Promise<void> {
    const result = await this.quota.check('storage_bytes', amount, { userId });
    if (!result.allowed) {
      // `allowed` is false only on a hard violation; the binding fields are then set.
      // eslint-disable-next-line no-restricted-syntax -- quota metric key, not user copy; QuotaExceededException localizes its message in @bge/quota
      throw new QuotaExceededException('storage_bytes', result.scope!, result.limit!, result.currentUsage!, amount);
    }
  }

  private probeImageDimensions(file: UploadedMediaFile): { height: number; width: number } | null {
    if (!file.mimetype.startsWith('image/')) {
      return null;
    }

    try {
      const { width, height } = imageSize(file.buffer);
      return typeof width === 'number' && typeof height === 'number' ? { width, height } : null;
    } catch (error) {
      this.logger.warn(
        `Failed to probe image dimensions for ${file.originalname}: ${error instanceof Error ? error.message : error}`,
      );
      return null;
    }
  }
}
