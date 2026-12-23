import type { MediaObject, MediaUpload } from '@bge/database';
import {
  Action,
  ContributionOrigin,
  MediaUploadProtocol,
  Prisma,
  QuotaScope,
  Reach,
  ResourceType,
} from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import { QuotaExceededException, QuotaService } from '@bge/quota';
import { MediaUrlSigner, StorageService } from '@bge/storage';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  batchTransactionCall,
  createMockAbilityService,
  createTestingModuleWithDb,
  MOCK_ACTING_USER_ID,
  MOCK_RESOURCE_CONDITION,
  paginationQuery,
  unwrapTransaction,
} from '@bge/testing';
import type { StoredObject } from '@boardgamesempire/storage-contract';
import {
  DriverNotRegisteredError,
  ObjectNotFoundError,
  PutCleanupError,
  SignatureExpiredError,
  SignatureInvalidError,
  StorageUnavailableError,
} from '@boardgamesempire/storage-contract';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createId } from '@paralleldrive/cuid2';
import { Http } from '@status/codes';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { MediaLinkService } from './link/link.service';
import { MediaContributionService } from './media-contribution.service';
import { MediaObjectService } from './media-object.service';
import { RangeNotSatisfiableException } from './range/range-not-satisfiable.exception';
import type { UploadClaim } from './upload/media-upload.service';
import { MediaUploadService } from './upload/media-upload.service';
import type { StagedFile } from './upload/staged-file';
import { UploadStaging } from './upload/upload-staging';

/** A 1×1 PNG, the smallest file `image-size` reads a size from. */
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

const UPLOAD_ID = createId();

const CLAIM: UploadClaim = { id: 'claim1', expiresAt: new Date('2026-12-19T12:00:00Z') };

describe('MediaObjectService', () => {
  let service: MediaObjectService;
  let db: MockDatabaseService;
  let ability: MockAbilityService;
  let storage: jest.Mocked<Pick<StorageService, 'put' | 'get' | 'head' | 'delete' | 'signedUrl'>> & {
    defaultWriteSlug: string;
  };
  let signer: jest.Mocked<Pick<MediaUrlSigner, 'verify'>>;
  let quota: jest.Mocked<Pick<QuotaService, 'check' | 'consume' | 'emitSoftOverages'>>;
  let contributions: jest.Mocked<Pick<MediaContributionService, 'createContributionWithin'>>;
  let mediaLink: jest.Mocked<Pick<MediaLinkService, 'assertSubjectReadable' | 'canLink'>>;
  let compose: jest.SpyInstance;
  let uploads: jest.Mocked<
    Pick<MediaUploadService, 'abandon' | 'claim' | 'completeWithin' | 'discard' | 'lockUploaderWithin' | 'release'>
  >;
  let staging: UploadStaging;
  let mediaRoot: string;
  let order: string[];
  let putBodies: string[];

  const stored: StoredObject = {
    key: 'k',
    size: 1234n,
    contentType: 'image/png',
    checksum: 'sha',
    etag: 'sha',
    lastModified: new Date(0),
    driverSlug: 'localdisk',
  };
  const row = {
    id: 'm1',
    ownerId: MOCK_ACTING_USER_ID,
    uploaderId: MOCK_ACTING_USER_ID,
    mimeType: 'image/png',
    driverKey: 'users/u/m1',
    driverSlug: 'localdisk',
    sizeBytes: 1234n,
    checksum: 'sha',
    etag: 'sha',
    reach: Reach.Private,
    originalName: 'cat.png',
    pageCount: 1,
    width: 800,
    height: 600,
    duration: null,
    codec: null,
    resolution: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } satisfies MediaObject;

  beforeEach(async () => {
    order = [];
    putBodies = [];
    contributions = { createContributionWithin: jest.fn().mockResolvedValue({ id: 'c1' }) };
    mediaLink = {
      assertSubjectReadable: jest.fn().mockResolvedValue(undefined),
      canLink: jest.fn().mockReturnValue(true),
    };

    // A real staging folder in a temp media root, so a refusal that must
    // remove the staged file is seen to.
    mediaRoot = await mkdtemp(join(tmpdir(), 'bge-media-object-'));
    staging = new UploadStaging({
      getOrThrow: jest.fn().mockReturnValue({ localDiskRoot: mediaRoot }),
    } as unknown as ConfigService);
    await staging.onModuleInit();
    uploads = {
      // As for an upload no other finalize has claimed: the row goes, and its staged file with it.
      abandon: jest.fn(async (id: string) => {
        order.push('abandon');
        await staging.remove(id);
      }),
      claim: jest.fn<Promise<UploadClaim>, Parameters<MediaUploadService['claim']>>(async () => {
        order.push('claim');
        return CLAIM;
      }),
      completeWithin: jest.fn<Promise<void>, Parameters<MediaUploadService['completeWithin']>>(async () => {
        order.push('delete-row');
      }),
      discard: jest.fn(async (id: string) => {
        order.push('discard');
        await staging.remove(id);
      }),
      lockUploaderWithin: jest.fn<Promise<void>, Parameters<MediaUploadService['lockUploaderWithin']>>(async () => {
        order.push('lock-uploader');
      }),
      release: jest.fn().mockResolvedValue(undefined),
    };

    ability = createMockAbilityService();
    ability.getCurrentAbilities.mockReturnValue([{ can: jest.fn().mockReturnValue(true) }] as never);
    storage = {
      defaultWriteSlug: 'localdisk',
      // Reads the body as a storage driver would, so the bytes it was given
      // can be checked and no file handle is left open.
      put: jest.fn<Promise<StoredObject>, Parameters<StorageService['put']>>(async (_key, body) => {
        order.push('put');
        const chunks: Buffer[] = [];
        for await (const chunk of body as Readable) {
          chunks.push(Buffer.from(chunk));
        }

        putBodies.push(Buffer.concat(chunks).toString('hex'));
        return stored;
      }),
      get: jest.fn(),
      head: jest.fn(),
      delete: jest.fn().mockResolvedValue(undefined),
      signedUrl: jest.fn(),
    };
    signer = { verify: jest.fn() };

    const allowed = {
      allowed: true,
      scope: null,
      currentUsage: null,
      limit: null,
      softOverage: false,
      constraints: [],
      softOverages: [],
    };

    quota = {
      check: jest.fn().mockResolvedValue(allowed),
      consume: jest.fn().mockResolvedValue(allowed),
      emitSoftOverages: jest.fn(),
    };
    const config = { getOrThrow: jest.fn().mockReturnValue({ signedUrlTtlSeconds: 300 }) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        MediaObjectService,
        // The REAL composer, over the mocked ability service, so the list's
        // where clause asserted below is the merge it actually runs.
        ScopeComposer,
        { provide: AbilityService, useValue: ability },
        { provide: StorageService, useValue: storage },
        { provide: MediaUrlSigner, useValue: signer },
        { provide: ConfigService, useValue: config },
        { provide: QuotaService, useValue: quota },
        { provide: MediaContributionService, useValue: contributions },
        { provide: MediaLinkService, useValue: mediaLink },
        { provide: MediaUploadService, useValue: uploads },
        { provide: UploadStaging, useValue: staging },
      ],
    });

    db = ctx.db;
    // This service does both: the upload path wraps its writes in a callback
    // transaction, and the paginated list reads rows + count as an array batch.
    unwrapTransaction(db);
    service = ctx.module.get(MediaObjectService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.resetAllMocks();
    jest.clearAllMocks();
    await rm(mediaRoot, { recursive: true, force: true });
  });

  describe('finalizeUpload (#1251)', () => {
    const contributeDto = { subjectType: ResourceType.Game, subjectId: 'g1', category: 'rulebook' };
    const key = `users/${MOCK_ACTING_USER_ID}/${UPLOAD_ID}`;

    function upload(overrides: Partial<MediaUpload> = {}): MediaUpload {
      return {
        id: UPLOAD_ID,
        uploaderId: MOCK_ACTING_USER_ID,
        protocol: MediaUploadProtocol.Multipart,
        declaredBytes: BigInt(ONE_PIXEL_PNG.length),
        mimeType: 'image/png',
        originalName: 'cat.png',
        contributeSubjectType: null,
        contributeSubjectId: null,
        contributeCategory: null,
        targetDriverSlug: null,
        targetDriverKey: null,
        claimId: null,
        tusUpload: null,
        expiresAt: new Date('2026-12-19T12:00:00Z'),
        createdAt: new Date('2026-12-18T12:00:00Z'),
        updatedAt: new Date('2026-12-18T12:00:00Z'),
        ...overrides,
      };
    }

    async function stage(bytes: Buffer): Promise<StagedFile> {
      const path = staging.pathFor(UPLOAD_ID);
      await writeFile(path, bytes);

      return { path, size: BigInt(bytes.length) };
    }

    async function isStaged(): Promise<boolean> {
      return access(staging.pathFor(UPLOAD_ID)).then(
        () => true,
        () => false,
      );
    }

    async function refusal(promise: Promise<unknown>): Promise<unknown> {
      return promise.then(
        () => {
          throw new Error('expected a refusal');
        },
        (error: unknown) => error,
      );
    }

    beforeEach(() => {
      db.mediaObject.create.mockImplementation((async () => {
        order.push('create-media');
        return row;
      }) as never);
      db.$transaction.mockImplementation(async (fn) => {
        order.push('begin');
        const result = await fn(db);
        order.push('commit');
        return result;
      });
    });

    it("puts the staged file's bytes under the uploader's key, then persists the row under the upload's id (#1251)", async () => {
      const staged = await stage(ONE_PIXEL_PNG);

      await expect(service.finalizeUpload(upload(), staged)).resolves.toEqual({ media: row, contribution: null });

      expect(storage.put).toHaveBeenCalledWith(
        key,
        expect.any(Readable),
        expect.objectContaining({ contentType: 'image/png', originalName: 'cat.png' }),
      );
      expect(putBodies).toEqual([ONE_PIXEL_PNG.toString('hex')]);
      expect(db.mediaObject.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          id: UPLOAD_ID,
          ownerId: MOCK_ACTING_USER_ID,
          uploaderId: MOCK_ACTING_USER_ID,
          reach: Reach.Private,
          driverSlug: 'localdisk',
          driverKey: key,
          sizeBytes: 1234n,
          checksum: 'sha',
          mimeType: 'image/png',
          originalName: 'cat.png',
        }),
      });
    });

    it('stores the width and height read from a staged image (#1258)', async () => {
      await service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG));

      expect(db.mediaObject.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ width: 1, height: 1 }) }),
      );
    });

    it('stores no dimensions for a document (#1258)', async () => {
      const staged = await stage(PDF_BYTES);

      await service.finalizeUpload(upload({ mimeType: 'application/pdf', declaredBytes: staged.size }), staged);

      expect(db.mediaObject.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ width: null, height: null }) }),
      );
    });

    // A crash after `put` must leave something the sweep can find, so the
    // locator goes on the row first (#1252). The claim itself is
    // MediaUploadService's; its spec covers what it refuses.
    it('claims the upload by recording where its bytes will go, before putting them (#1252)', async () => {
      await service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG));

      expect(uploads.claim).toHaveBeenCalledWith(expect.objectContaining({ id: UPLOAD_ID }), {
        driverSlug: 'localdisk',
        driverKey: key,
      });
      expect(order).toEqual(['claim', 'put', 'begin', 'lock-uploader', 'create-media', 'delete-row', 'commit']);
    });

    // An open of the same uploader reads open uploads, then stored usage.
    // Without the lock, this commit could land between the two reads and the
    // open would count the bytes twice (#1251).
    it("takes the uploader's lock first in the transaction that turns the upload into media (#1251)", async () => {
      await service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG));

      expect(uploads.lockUploaderWithin).toHaveBeenCalledWith(db, MOCK_ACTING_USER_ID);
      // The database mocks keep their own call counter, so the order array says it.
      expect(order.slice(order.indexOf('begin'), order.indexOf('begin') + 2)).toEqual(['begin', 'lock-uploader']);
    });

    // A second finalize of one upload (a retried last request) must not put
    // over, then compensate away, the bytes the first one stored. The row and
    // the staged file belong to the finalize that claimed them (#1251).
    it('refuses with 409 UPLOAD_ALREADY_FINISHING when another finalize holds the upload, touching nothing (#1251)', async () => {
      uploads.claim.mockRejectedValue(
        new CodedHttpException(Http.Conflict, 'UPLOAD_ALREADY_FINISHING', t('errors.upload.already_finishing')),
      );

      const error = await refusal(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG)));

      expect(error).toBeInstanceOf(CodedHttpException);
      expect((error as CodedHttpException).getStatus()).toBe(Http.Conflict);
      expect((error as CodedHttpException).code).toBe('UPLOAD_ALREADY_FINISHING');
      expect(storage.put).not.toHaveBeenCalled();
      expect(storage.delete).not.toHaveBeenCalled();
      expect(uploads.discard).not.toHaveBeenCalled();
      expect(db.mediaUpload.deleteMany).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
      await expect(isStaged()).resolves.toBe(true);
    });

    it('deletes the row inside the transaction that creates the media, then removes the staged file (#1251)', async () => {
      await service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG));

      expect(uploads.completeWithin).toHaveBeenCalledWith(db, UPLOAD_ID);
      expect(order).toEqual(['claim', 'put', 'begin', 'lock-uploader', 'create-media', 'delete-row', 'commit']);
      expect(uploads.discard).not.toHaveBeenCalled();
      await expect(isStaged()).resolves.toBe(false);
    });

    it('still answers with the media when the staged file cannot be removed afterwards (#1251)', async () => {
      const staged = await stage(ONE_PIXEL_PNG);
      jest.spyOn(staging, 'remove').mockRejectedValueOnce(new Error('EBUSY'));

      await expect(service.finalizeUpload(upload(), staged)).resolves.toEqual({ media: row, contribution: null });
    });

    // The guard already asked this of a multipart request; a tus upload's last
    // request may come long after its first, so the question is asked again.
    it('refuses with 403 when the actor may no longer create media, and drops the upload unread (#1251)', async () => {
      ability.getCurrentAbilities.mockReturnValue([{ can: jest.fn().mockReturnValue(false) }] as never);

      const error = await refusal(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG)));

      expect(error).toBeInstanceOf(CodedHttpException);
      expect((error as CodedHttpException).getStatus()).toBe(Http.Forbidden);
      expect((error as CodedHttpException).code).toBe('UPLOAD_FORBIDDEN');
      expect((error as CodedHttpException).getResponse()).toMatchObject({ message: t('common.forbidden.action') });
      expect(uploads.abandon).toHaveBeenCalledWith(UPLOAD_ID);
      expect(storage.put).not.toHaveBeenCalled();
      await expect(isStaged()).resolves.toBe(false);
    });

    it('refuses with 403 when the actor has no ability at all (#1251)', async () => {
      ability.getCurrentAbilities.mockReturnValue([]);

      await expect(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG))).rejects.toMatchObject({
        code: 'UPLOAD_FORBIDDEN',
      });
      expect(storage.put).not.toHaveBeenCalled();
    });

    it('refuses a contribution with 403 when the actor may create media but not contributions (#1251)', async () => {
      const can = jest.fn((_action: Action, subject: ResourceType) => subject === ResourceType.MediaObject);
      ability.getCurrentAbilities.mockReturnValue([{ can }] as never);

      await expect(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG), contributeDto)).rejects.toMatchObject({
        code: 'UPLOAD_FORBIDDEN',
      });
      expect(can).toHaveBeenCalledWith(Action.create, ResourceType.MediaContribution);
      expect(storage.put).not.toHaveBeenCalled();
    });

    it('refuses a staged file larger than declared with 413 UPLOAD_TOO_LARGE (#1251)', async () => {
      const staged = await stage(ONE_PIXEL_PNG);

      const error = await refusal(service.finalizeUpload(upload({ declaredBytes: staged.size - 1n }), staged));

      expect(error).toBeInstanceOf(CodedHttpException);
      expect((error as CodedHttpException).getStatus()).toBe(Http.PayloadTooLarge);
      expect((error as CodedHttpException).code).toBe('UPLOAD_TOO_LARGE');
      expect(uploads.abandon).toHaveBeenCalledWith(UPLOAD_ID);
      expect(storage.put).not.toHaveBeenCalled();
    });

    // A renamed file must not be stored, and then served inline, under a type
    // it is not.
    it('refuses PDF bytes declared as a PNG with 415 UPLOAD_TYPE_MISMATCH, and removes the staged file (#1258)', async () => {
      const staged = await stage(PDF_BYTES);

      const error = await refusal(service.finalizeUpload(upload({ declaredBytes: staged.size }), staged));

      expect(error).toBeInstanceOf(CodedHttpException);
      expect((error as CodedHttpException).getStatus()).toBe(Http.UnsupportedMediaType);
      expect((error as CodedHttpException).code).toBe('UPLOAD_TYPE_MISMATCH');
      expect(JSON.stringify((error as CodedHttpException).getResponse())).toContain('image/png');
      expect(uploads.abandon).toHaveBeenCalledWith(UPLOAD_ID);
      expect(storage.put).not.toHaveBeenCalled();
      await expect(isStaged()).resolves.toBe(false);
    });

    it('refuses an image whose size cannot be read with 415 UPLOAD_IMAGE_UNREADABLE (#1258)', async () => {
      const staged = await stage(ONE_PIXEL_PNG.subarray(0, 12));

      const error = await refusal(service.finalizeUpload(upload(), staged));

      expect(error).toBeInstanceOf(CodedHttpException);
      expect((error as CodedHttpException).getStatus()).toBe(Http.UnsupportedMediaType);
      expect((error as CodedHttpException).code).toBe('UPLOAD_IMAGE_UNREADABLE');
      expect(uploads.abandon).toHaveBeenCalledWith(UPLOAD_ID);
      expect(storage.put).not.toHaveBeenCalled();
    });

    it('refuses a contribution the type cannot attach to with 400, before writing bytes (#1251)', async () => {
      mediaLink.canLink.mockReturnValue(false);

      await expect(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG), contributeDto)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(uploads.abandon).toHaveBeenCalledWith(UPLOAD_ID);
      expect(storage.put).not.toHaveBeenCalled();
    });

    // Asked again as the contribution is made, but first here, so a subject
    // the uploader can't see costs no stored bytes (#1251).
    it('refuses a contribution to a subject the uploader cannot read before writing bytes (#1251)', async () => {
      mediaLink.assertSubjectReadable.mockRejectedValue(new ForbiddenException());

      await expect(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG), contributeDto)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mediaLink.assertSubjectReadable).toHaveBeenCalledWith(ResourceType.Game, 'g1');
      expect(storage.put).not.toHaveBeenCalled();
    });

    // The quota may have changed since the upload opened; a hard cap refuses
    // it before its bytes are copied into storage.
    it('refuses an upload over the hard storage quota before touching storage (#1251)', async () => {
      quota.check.mockResolvedValue({
        allowed: false,
        scope: QuotaScope.User,
        currentUsage: 100n,
        limit: 100n,
        softOverage: false,
        constraints: [],
        softOverages: [],
      });

      const staged = await stage(ONE_PIXEL_PNG);
      await expect(service.finalizeUpload(upload(), staged)).rejects.toBeInstanceOf(QuotaExceededException);

      expect(quota.check).toHaveBeenCalledWith('storage_bytes', staged.size, { userId: MOCK_ACTING_USER_ID }, db);
      expect(uploads.abandon).toHaveBeenCalledWith(UPLOAD_ID);
      expect(storage.put).not.toHaveBeenCalled();
      expect(db.mediaObject.create).not.toHaveBeenCalled();
    });

    it('consumes the authoritative stored size atomically, inside the transaction (#1251)', async () => {
      await service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG)); // stored.size = 1234n

      expect(quota.consume).toHaveBeenCalledWith('storage_bytes', 1234n, { userId: MOCK_ACTING_USER_ID }, db);
    });

    it('deletes the stored bytes and drops the upload when the stored size pushes over quota (#1251)', async () => {
      quota.consume.mockResolvedValue({
        allowed: false,
        scope: QuotaScope.User,
        currentUsage: 100n,
        limit: 100n,
        softOverage: false,
        constraints: [],
        softOverages: [],
      });

      await expect(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG))).rejects.toBeInstanceOf(
        QuotaExceededException,
      );
      expect(storage.delete).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: key });
      expect(db.mediaObject.create).not.toHaveBeenCalled();
      expect(uploads.discard).toHaveBeenCalledWith(UPLOAD_ID);
    });

    // Once the bytes are gone the row is dropped, which frees its slot among
    // the uploader's open uploads.
    it('deletes the stored bytes, removes the staged file and drops the row when the transaction fails (#1251)', async () => {
      db.mediaObject.create.mockRejectedValue(new Error('db down'));

      await expect(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG))).rejects.toThrow('db down');

      expect(storage.delete).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: key });
      expect(uploads.discard).toHaveBeenCalledWith(UPLOAD_ID);
      await expect(isStaged()).resolves.toBe(false);
    });

    // Bytes that could not be deleted stay findable: the row keeps the
    // locator, and the sweep deletes them when it expires (#1252).
    it('keeps the row and its locator for the sweep when the bytes cannot be deleted either (#1252)', async () => {
      db.mediaObject.create.mockRejectedValue(new Error('db down'));
      storage.delete.mockRejectedValue(new Error('disk gone'));

      await expect(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG))).rejects.toThrow('db down');

      expect(uploads.discard).not.toHaveBeenCalled();
      expect(db.mediaUpload.deleteMany).not.toHaveBeenCalled();
      await expect(isStaged()).resolves.toBe(false);
    });

    // A driver may do other work before it reads the body. A stream that
    // failed to open meanwhile has no listener yet, and its unhandled 'error'
    // would end the process, so the file is opened before the driver is called.
    it('rejects, and drops the upload, when the staged file cannot be opened for the put (#1251)', async () => {
      const staged = await stage(ONE_PIXEL_PNG);
      uploads.claim.mockImplementation(async () => {
        await staging.remove(UPLOAD_ID); // gone once the checks have read it
        return CLAIM;
      });

      await expect(service.finalizeUpload(upload(), staged)).rejects.toMatchObject({ code: 'ENOENT' });

      expect(storage.put).not.toHaveBeenCalled();
      expect(uploads.discard).toHaveBeenCalledWith(UPLOAD_ID);
    });

    // The sweep may take the upload while its bytes are still being written, if
    // that outlasts the idle window. The media is then never committed (#1252).
    it('commits no media, and deletes the bytes, when the upload expired while they were written (#1252)', async () => {
      uploads.completeWithin.mockRejectedValue(
        new CodedHttpException(Http.NotFound, 'UPLOAD_NOT_FOUND', t('errors.upload.not_found')),
      );

      const error = await refusal(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG)));

      expect((error as CodedHttpException).code).toBe('UPLOAD_NOT_FOUND');
      expect(order).not.toContain('commit');
      expect(storage.delete).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: key });
    });

    // A put that throws stored nothing (the StorageDriver contract), so no
    // delete follows it: in an outage the delete would fail too (#62).
    it('deletes nothing, and drops a multipart upload, when the put itself fails (#62)', async () => {
      storage.put.mockRejectedValue(new Error('disk full'));

      await expect(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG))).rejects.toThrow('disk full');

      expect(storage.delete).not.toHaveBeenCalled();
      expect(uploads.discard).toHaveBeenCalledWith(UPLOAD_ID);
    });

    // A storage outage isn't a refusal of the upload: a resumable upload keeps
    // its row and its staged file, so the client can send its last part again
    // once storage is back, rather than the whole file (#62).
    it('keeps a tus upload, releasing its claim, when storage refuses the put (#62)', async () => {
      storage.put.mockRejectedValue(new StorageUnavailableError('storage down', { retryable: true }));

      const error = await refusal(
        service.finalizeUpload(upload({ protocol: MediaUploadProtocol.Tus }), await stage(ONE_PIXEL_PNG)),
      );

      expect(error).toBeInstanceOf(StorageUnavailableError);
      expect(storage.delete).not.toHaveBeenCalled();
      expect(uploads.release).toHaveBeenCalledWith(UPLOAD_ID, CLAIM);
      expect(uploads.discard).not.toHaveBeenCalled();
      await expect(isStaged()).resolves.toBe(true);
    });

    it('keeps a tus upload when the database drops the connection mid-transaction, once its bytes are deleted (#62)', async () => {
      const reset = new Prisma.PrismaClientKnownRequestError('Server has closed the connection.', {
        code: 'P1017',
        clientVersion: '7',
      });
      db.mediaObject.create.mockRejectedValue(reset);

      const error = await refusal(
        service.finalizeUpload(upload({ protocol: MediaUploadProtocol.Tus }), await stage(ONE_PIXEL_PNG)),
      );

      expect(error).toBe(reset);
      expect(storage.delete).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: key });
      expect(uploads.release).toHaveBeenCalledWith(UPLOAD_ID, CLAIM);
      expect(uploads.discard).not.toHaveBeenCalled();
      await expect(isStaged()).resolves.toBe(true);
    });

    it('keeps a tus upload whose transaction deadlocked (#62)', async () => {
      db.mediaObject.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('write conflict or a deadlock', { code: 'P2034', clientVersion: '7' }),
      );

      await refusal(service.finalizeUpload(upload({ protocol: MediaUploadProtocol.Tus }), await stage(ONE_PIXEL_PNG)));

      expect(uploads.release).toHaveBeenCalledWith(UPLOAD_ID, CLAIM);
      expect(uploads.discard).not.toHaveBeenCalled();
    });

    // The database can commit and lose the connection before it says so. The
    // media then exists, and deleting its bytes would leave it broken for good.
    describe('when the commit fails (#62)', () => {
      const lost = new Prisma.PrismaClientKnownRequestError('Server has closed the connection.', {
        code: 'P1017',
        clientVersion: '7',
      });

      /** The first transaction runs to its end, then its commit fails; later ones answer as usual. */
      const failCommit = () =>
        db.$transaction.mockImplementationOnce(async (fn) => {
          await fn(db);
          throw lost;
        });

      it.each([MediaUploadProtocol.Tus, MediaUploadProtocol.Multipart])(
        'answers with the media of a %s upload, keeping its bytes, when the commit had landed',
        async (protocol) => {
          failCommit();
          db.mediaObject.findUnique.mockResolvedValue({ id: UPLOAD_ID } as never);

          await expect(service.finalizeUpload(upload({ protocol }), await stage(ONE_PIXEL_PNG))).resolves.toEqual({
            media: row,
            contribution: null,
          });

          expect(storage.delete).not.toHaveBeenCalled();
          expect(uploads.release).not.toHaveBeenCalled();
          expect(uploads.discard).not.toHaveBeenCalled();
          await expect(isStaged()).resolves.toBe(false);
        },
      );

      // The lock is held to the end of the transaction that lost its
      // connection, so waiting for it means that transaction is settled.
      it("asks under the uploader's lock whether it had landed", async () => {
        failCommit();
        db.mediaObject.findUnique.mockImplementation((async () => {
          order.push('look-up');
          return { id: UPLOAD_ID };
        }) as never);

        await service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG));

        expect(order.slice(-4)).toEqual(['begin', 'lock-uploader', 'look-up', 'commit']);
      });

      it('deletes the bytes and keeps a tus upload to be finished again when it had not', async () => {
        failCommit();
        db.mediaObject.findUnique.mockResolvedValue(null);

        const error = await refusal(
          service.finalizeUpload(upload({ protocol: MediaUploadProtocol.Tus }), await stage(ONE_PIXEL_PNG)),
        );

        expect(error).toBe(lost);
        expect(storage.delete).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: key });
        expect(uploads.release).toHaveBeenCalledWith(UPLOAD_ID, CLAIM);
      });

      // The row, if it is still there, keeps the locator: the sweep deletes the
      // bytes with it. If it isn't, the bytes are the media's.
      it('keeps the bytes and the claim when the database is still down and cannot say', async () => {
        failCommit();
        db.$transaction.mockRejectedValueOnce(new Error('still down'));

        const error = await refusal(
          service.finalizeUpload(upload({ protocol: MediaUploadProtocol.Tus }), await stage(ONE_PIXEL_PNG)),
        );

        expect(error).toBe(lost);
        expect(storage.delete).not.toHaveBeenCalled();
        expect(uploads.release).not.toHaveBeenCalled();
        expect(uploads.discard).not.toHaveBeenCalled();
      });
    });

    it('drops a tus upload the transaction refuses, such as over quota (#62)', async () => {
      quota.consume.mockResolvedValue({
        allowed: false,
        scope: QuotaScope.User,
        currentUsage: 100n,
        limit: 100n,
        softOverage: false,
        constraints: [],
        softOverages: [],
      });

      await expect(
        service.finalizeUpload(upload({ protocol: MediaUploadProtocol.Tus }), await stage(ONE_PIXEL_PNG)),
      ).rejects.toBeInstanceOf(QuotaExceededException);

      expect(uploads.release).not.toHaveBeenCalled();
      expect(uploads.discard).toHaveBeenCalledWith(UPLOAD_ID);
    });

    it('drops a tus upload when what failed is not an outage (#62)', async () => {
      storage.put.mockRejectedValue(new Error('unexpected'));

      await expect(
        service.finalizeUpload(upload({ protocol: MediaUploadProtocol.Tus }), await stage(ONE_PIXEL_PNG)),
      ).rejects.toThrow('unexpected');

      expect(uploads.release).not.toHaveBeenCalled();
      expect(uploads.discard).toHaveBeenCalledWith(UPLOAD_ID);
    });

    // Bytes that may still be stored keep the locator for the sweep, so the
    // claim can't be released (#1252). That takes storage failing between
    // the put and the delete after a failed transaction.
    it('keeps the claim of a tus upload whose stored bytes could not be deleted (#62)', async () => {
      db.mediaObject.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Server has closed the connection.', {
          code: 'P1017',
          clientVersion: '7',
        }),
      );
      storage.delete.mockRejectedValue(new StorageUnavailableError('storage down', { retryable: true }));

      await refusal(service.finalizeUpload(upload({ protocol: MediaUploadProtocol.Tus }), await stage(ONE_PIXEL_PNG)));

      expect(uploads.release).not.toHaveBeenCalled();
      expect(uploads.discard).not.toHaveBeenCalled();
      await expect(isStaged()).resolves.toBe(false);
    });

    // The driver says bytes of the failed put may remain, so the row keeps
    // their locator for the sweep, whatever protocol sent it (#1252). The
    // answer is still that of the failure itself.
    it.each([MediaUploadProtocol.Tus, MediaUploadProtocol.Multipart])(
      'keeps the claim of a %s upload whose failed put could not be cleaned up, and rethrows the failure (#62)',
      async (protocol) => {
        const failure = new StorageUnavailableError('storage down', { retryable: true });
        storage.put.mockRejectedValue(new PutCleanupError(key, { cause: failure }));

        const error = await refusal(service.finalizeUpload(upload({ protocol }), await stage(ONE_PIXEL_PNG)));

        expect(error).toBe(failure);
        expect(storage.delete).not.toHaveBeenCalled();
        expect(uploads.release).not.toHaveBeenCalled();
        expect(uploads.discard).not.toHaveBeenCalled();
        await expect(isStaged()).resolves.toBe(false);
      },
    );

    // A check the database couldn't answer refused nothing. Nothing is
    // claimed yet, so keeping the upload is enough to resume it (#62).
    it.each([
      ['the quota', () => quota.check],
      ['the subject of a contribution', () => mediaLink.assertSubjectReadable],
    ])('keeps a tus upload when the database fails while checking %s (#62)', async (_check, read) => {
      const reset = new Prisma.PrismaClientKnownRequestError('Server has closed the connection.', {
        code: 'P1017',
        clientVersion: '7',
      });
      read().mockRejectedValue(reset);
      const resumable = upload({
        protocol: MediaUploadProtocol.Tus,
        contributeSubjectType: ResourceType.Game,
        contributeSubjectId: 'g1',
      });

      const error = await refusal(service.finalizeUpload(resumable, await stage(ONE_PIXEL_PNG)));

      expect(error).toBe(reset);
      expect(uploads.abandon).not.toHaveBeenCalled();
      expect(uploads.claim).not.toHaveBeenCalled();
      await expect(isStaged()).resolves.toBe(true);
    });

    it('drops a multipart upload when the database fails while checking it, as there is nothing to resume (#62)', async () => {
      quota.check.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Server has closed the connection.', {
          code: 'P1017',
          clientVersion: '7',
        }),
      );

      await refusal(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG)));

      expect(uploads.abandon).toHaveBeenCalledWith(UPLOAD_ID);
    });

    it('drops a multipart upload when storage fails, as there is nothing to resume (#1251)', async () => {
      storage.put.mockRejectedValue(new StorageUnavailableError('storage down', { retryable: true }));

      await refusal(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG)));

      expect(uploads.release).not.toHaveBeenCalled();
      expect(uploads.discard).toHaveBeenCalledWith(UPLOAD_ID);
    });

    it('emits collected soft-overage warnings only after the transaction commits', async () => {
      const warning = {
        scope: QuotaScope.User,
        scopeId: MOCK_ACTING_USER_ID,
        resource: 'storage_bytes' as const,
        currentUsage: '900',
        attemptedAmount: '1234',
        limit: '1000',
      };
      quota.consume.mockResolvedValue({
        allowed: true,
        scope: QuotaScope.User,
        currentUsage: 900n,
        limit: 1000n,
        softOverage: true,
        constraints: [],
        softOverages: [warning],
      });
      quota.emitSoftOverages.mockImplementation(() => {
        order.push('emit');
      });

      await service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG));

      expect(quota.emitSoftOverages).toHaveBeenCalledWith([warning]);
      expect(order.indexOf('emit')).toBeGreaterThan(order.indexOf('commit'));
    });

    it('creates the media and records a DirectUpload contribution in the same transaction', async () => {
      const postFlip = { ...row, reach: Reach.Public, ownerId: 'svc' };
      db.mediaObject.findUniqueOrThrow.mockResolvedValue(postFlip); // post-flip re-read

      const result = await service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG), contributeDto);

      expect(contributions.createContributionWithin).toHaveBeenCalledWith(
        db,
        UPLOAD_ID,
        contributeDto,
        ContributionOrigin.DirectUpload,
        MOCK_ACTING_USER_ID,
      );
      expect(mediaLink.canLink).toHaveBeenCalledWith('image/png', ResourceType.Game);
      expect(result).toEqual({ media: postFlip, contribution: { id: 'c1' } });
      expect(order).toEqual(['claim', 'put', 'begin', 'lock-uploader', 'create-media', 'delete-row', 'commit']);
    });

    // A tus upload carries its contribution on the row, since no form comes
    // with its last request.
    it("contributes from the row's own columns when no form is passed (#62)", async () => {
      db.mediaObject.findUniqueOrThrow.mockResolvedValue(row);

      await service.finalizeUpload(
        upload({ contributeSubjectType: ResourceType.Event, contributeSubjectId: 'e1', contributeCategory: null }),
        await stage(ONE_PIXEL_PNG),
      );

      expect(contributions.createContributionWithin).toHaveBeenCalledWith(
        db,
        UPLOAD_ID,
        { subjectType: ResourceType.Event, subjectId: 'e1', category: undefined },
        ContributionOrigin.DirectUpload,
        MOCK_ACTING_USER_ID,
      );
    });

    it('records no contribution for a plain upload', async () => {
      await service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG));

      expect(contributions.createContributionWithin).not.toHaveBeenCalled();
    });

    it('compensates stored bytes, and never emits a soft overage, when the contribution rolls the transaction back', async () => {
      quota.consume.mockResolvedValue({
        allowed: true,
        scope: QuotaScope.User,
        currentUsage: 900n,
        limit: 1000n,
        softOverage: true,
        constraints: [],
        softOverages: [
          {
            scope: QuotaScope.User,
            scopeId: MOCK_ACTING_USER_ID,
            resource: 'storage_bytes',
            currentUsage: '900',
            attemptedAmount: '1234',
            limit: '1000',
          },
        ],
      });
      contributions.createContributionWithin.mockRejectedValueOnce(new ConflictException('dup'));

      await expect(service.finalizeUpload(upload(), await stage(ONE_PIXEL_PNG), contributeDto)).rejects.toBeInstanceOf(
        ConflictException,
      );

      expect(storage.delete).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: key });
      expect(quota.emitSoftOverages).not.toHaveBeenCalled();
      expect(uploads.completeWithin).not.toHaveBeenCalled();
    });
  });

  describe('findById', () => {
    it('applies read conditions and returns the row', async () => {
      db.mediaObject.findUnique.mockResolvedValue(row);
      await expect(service.findById('m1')).resolves.toBe(row);
      expect(ability.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.MediaObject, Action.read);
      expect(db.mediaObject.findUnique).toHaveBeenCalledWith({ where: { id: 'm1', AND: [MOCK_RESOURCE_CONDITION] } });
    });

    it('throws NotFound when absent or inaccessible', async () => {
      db.mediaObject.findUnique.mockResolvedValue(null);
      await expect(service.findById('m1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('createSignedUrl', () => {
    it('mints a GET URL bound to mime + owner', async () => {
      db.mediaObject.findUnique.mockResolvedValue(row);
      storage.signedUrl.mockResolvedValue({ url: 'https://x', expiresAt: new Date(0), method: 'GET' });

      await service.createSignedUrl('m1');
      expect(storage.signedUrl).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: 'users/u/m1' }, 'get', {
        ttlSeconds: 300,
        contentType: 'image/png',
        bindings: { ownerId: MOCK_ACTING_USER_ID },
      });
    });
  });

  describe('delete', () => {
    it('deletes the row (access-checked) then the bytes', async () => {
      db.mediaObject.delete.mockResolvedValue(row);
      await service.delete('m1');
      expect(ability.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.MediaObject, Action.delete);
      expect(storage.delete).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: 'users/u/m1' });
    });

    it('maps a missing/forbidden row to NotFound', async () => {
      db.mediaObject.delete.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('x', { code: 'P2025', clientVersion: '7' }),
      );
      await expect(service.delete('m1')).rejects.toBeInstanceOf(NotFoundException);
      expect(storage.delete).not.toHaveBeenCalled();
    });
  });

  describe('getVerifiedStream', () => {
    const query = { slug: 'localdisk', key: 'users/u/m1', op: 'get', exp: '9999999999', sig: 'deadbeef' } as const;

    beforeEach(() => db.mediaObject.findUnique.mockResolvedValue(row));

    it('verifies and returns the stream', async () => {
      signer.verify.mockResolvedValue(undefined);
      storage.get.mockResolvedValue({ body: Readable.from(Buffer.from('x')), metadata: stored });

      const result = await service.getVerifiedStream(query);
      expect(result.contentType).toBe('image/png');
      expect(signer.verify).toHaveBeenCalledWith(
        expect.objectContaining({
          key: 'users/u/m1',
          op: 'get',
          expiresAt: 9999999999,
          contentType: 'image/png',
          bindings: { ownerId: MOCK_ACTING_USER_ID },
        }),
        'deadbeef',
      );
    });

    it('verifies and resolves row + bytes by the URL slug, then returns the stream', async () => {
      signer.verify.mockResolvedValue(undefined);
      storage.get.mockResolvedValue({ body: Readable.from(Buffer.from('x')), metadata: stored });

      const result = await service.getVerifiedStream(query);
      expect(result.contentType).toBe('image/png');

      expect(db.mediaObject.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { driverSlug_driverKey: { driverSlug: 'localdisk', driverKey: 'users/u/m1' } },
        }),
      );
      expect(storage.get).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: 'users/u/m1' }, undefined);
      expect(signer.verify).toHaveBeenCalledWith(
        expect.objectContaining({
          slug: 'localdisk',
          key: 'users/u/m1',
          op: 'get',
          expiresAt: 9999999999,
          contentType: 'image/png',
          bindings: { ownerId: MOCK_ACTING_USER_ID },
        }),
        'deadbeef',
      );
    });

    it('returns 403 (not 404) for an unknown key — no existence oracle', async () => {
      db.mediaObject.findUnique.mockResolvedValue(null);
      await expect(service.getVerifiedStream(query)).rejects.toBeInstanceOf(ForbiddenException);
      expect(signer.verify).not.toHaveBeenCalled();
    });

    it('serves inline-safe types inline and others as attachment', async () => {
      signer.verify.mockResolvedValue(undefined);
      storage.get.mockResolvedValue({ body: Readable.from(Buffer.from('x')), metadata: stored });

      db.mediaObject.findUnique.mockResolvedValue({
        ownerId: 'u1',
        mimeType: 'image/png',
        originalName: 'a.png',
        sizeBytes: 1234n,
        checksum: 'sha',
      } as never);
      await expect(service.getVerifiedStream(query)).resolves.toMatchObject({
        contentDisposition: expect.stringMatching(/^inline;/),
      });

      db.mediaObject.findUnique.mockResolvedValue({
        ownerId: 'u1',
        mimeType: 'text/plain',
        originalName: 'a.txt',
        sizeBytes: 1234n,
        checksum: 'sha',
      } as never);
      await expect(service.getVerifiedStream(query)).resolves.toMatchObject({
        contentDisposition: expect.stringMatching(/^attachment;/),
      });
    });

    it('maps an expired signature to 410 Gone', async () => {
      signer.verify.mockRejectedValue(new SignatureExpiredError());
      await expect(service.getVerifiedStream(query)).rejects.toBeInstanceOf(GoneException);
    });

    it('maps an invalid signature to 403 Forbidden', async () => {
      signer.verify.mockRejectedValue(new SignatureInvalidError());
      await expect(service.getVerifiedStream(query)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('404s when the row exists but bytes are gone', async () => {
      signer.verify.mockResolvedValue(undefined);
      storage.get.mockRejectedValue(new ObjectNotFoundError('users/u/m1'));
      await expect(service.getVerifiedStream(query)).rejects.toBeInstanceOf(NotFoundException);
    });

    describe('Range requests (#62)', () => {
      const bytes = () => Readable.from(Buffer.from('cdef'));
      const rangeRow = { ownerId: MOCK_ACTING_USER_ID, mimeType: 'application/pdf', originalName: 'a.pdf' };

      beforeEach(() => {
        signer.verify.mockResolvedValue(undefined);
        storage.get.mockResolvedValue({ body: bytes(), metadata: { ...stored, size: 10n } });
        db.mediaObject.findUnique.mockResolvedValue({ ...rangeRow, sizeBytes: 10n, checksum: 'abc123' } as never);
      });

      it('reads the whole file and reports its size and strong entity tag when no Range is sent', async () => {
        const result = await service.getVerifiedStream(query);

        expect(storage.get).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: 'users/u/m1' }, undefined);
        expect(result).toMatchObject({ size: 10, etag: '"abc123"' });
        expect(result.range).toBeUndefined();
      });

      it('reads only the requested bytes and returns the range', async () => {
        const result = await service.getVerifiedStream(query, { range: 'bytes=2-5' });

        expect(storage.get).toHaveBeenCalledWith(
          { driverSlug: 'localdisk', driverKey: 'users/u/m1' },
          { range: { start: 2, end: 5 } },
        );
        expect(result).toMatchObject({ size: 10, range: { start: 2, end: 5 } });
      });

      it('reads the whole file when If-Range is a stale entity tag', async () => {
        const result = await service.getVerifiedStream(query, { range: 'bytes=2-5', ifRange: '"stale"' });

        expect(storage.get).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: 'users/u/m1' }, undefined);
        expect(result.range).toBeUndefined();
      });

      it('refuses a range outside the file with 416 MEDIA_RANGE_NOT_SATISFIABLE, carrying the size, before reading bytes', async () => {
        storage.head.mockResolvedValue({ ...stored, size: 10n });
        const refusal = await service.getVerifiedStream(query, { range: 'bytes=20-' }).catch((error: unknown) => error);

        if (!(refusal instanceof RangeNotSatisfiableException)) {
          throw refusal;
        }

        expect(refusal.getStatus()).toBe(416);
        expect(refusal).toMatchObject({ code: 'MEDIA_RANGE_NOT_SATISFIABLE', size: 10 });
        expect(storage.get).not.toHaveBeenCalled();
        expect(storage.head).toHaveBeenCalledWith({ driverSlug: 'localdisk', driverKey: 'users/u/m1' });
      });

      // A 416 says the file is whole and only the offset is wrong, which is
      // false of a file that is gone or cut short; those answer as a request
      // without a range does (#62).
      it('answers 404, not 416, when the bytes behind an unsatisfiable range are missing', async () => {
        storage.head.mockRejectedValue(new ObjectNotFoundError('users/u/m1'));

        await expect(service.getVerifiedStream(query, { range: 'bytes=20-' })).rejects.toBeInstanceOf(
          NotFoundException,
        );
      });

      it('answers 404, not 416, when the driver behind an unsatisfiable range is no longer configured (#100)', async () => {
        storage.head.mockRejectedValue(new DriverNotRegisteredError('localdisk'));

        await expect(service.getVerifiedStream(query, { range: 'bytes=20-' })).rejects.toBeInstanceOf(
          NotFoundException,
        );
      });

      it('answers 404, not 416, when the bytes behind an unsatisfiable range differ in size from the row', async () => {
        storage.head.mockResolvedValue({ ...stored, size: 4n });

        await expect(service.getVerifiedStream(query, { range: 'bytes=20-' })).rejects.toBeInstanceOf(
          NotFoundException,
        );
      });

      it('checks the signature before it answers a range, so a bad signature is never a 416', async () => {
        signer.verify.mockRejectedValue(new SignatureInvalidError());

        await expect(service.getVerifiedStream(query, { range: 'bytes=20-' })).rejects.toBeInstanceOf(
          ForbiddenException,
        );
      });
    });

    it('refuses to serve media whose bytes differ in size from its row, rather than promise a Content-Length it cannot meet (#62)', async () => {
      signer.verify.mockResolvedValue(undefined);
      const body = Readable.from(Buffer.from('abcd'));
      storage.get.mockResolvedValue({ body, metadata: { ...stored, size: 4n } });
      db.mediaObject.findUnique.mockResolvedValue({
        ownerId: MOCK_ACTING_USER_ID,
        mimeType: 'application/pdf',
        originalName: 'a.pdf',
        sizeBytes: 10n,
        checksum: 'abc123',
      } as never);

      await expect(service.getVerifiedStream(query)).rejects.toBeInstanceOf(NotFoundException);
      expect(body.destroyed).toBe(true);
    });

    // A file stream opens after `get` returns, so a file removed in between
    // errors after the refusal; with no listener that error ends the process (#62).
    it('keeps an error from the refused body after the size refusal from reaching the process (#62)', async () => {
      signer.verify.mockResolvedValue(undefined);
      const body = new PassThrough();
      storage.get.mockResolvedValue({ body, metadata: { ...stored, size: 4n } });
      db.mediaObject.findUnique.mockResolvedValue({
        ownerId: MOCK_ACTING_USER_ID,
        mimeType: 'application/pdf',
        originalName: 'a.pdf',
        sizeBytes: 10n,
        checksum: 'abc123',
      } as never);

      await expect(service.getVerifiedStream(query)).rejects.toBeInstanceOf(NotFoundException);
      expect(() => body.emit('error', new Error('ENOENT'))).not.toThrow();
    });

    it('404s when the recorded driver is no longer configured (#100)', async () => {
      signer.verify.mockResolvedValue(undefined);
      storage.get.mockRejectedValue(new DriverNotRegisteredError('localdisk'));
      await expect(service.getVerifiedStream(query)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  /**
   * #514. `GET /media` took the caller's ceiling as its answer set, so it
   * listed a user their own media plus every other user's Public media, and
   * staff every object on the server, `read:public_content` being a read on
   * `all`. It now declares the caller's own media, and the ceiling only clips
   * it. Another user's media stays readable by id for whoever could read it
   * before. It is narrowed out of the list, not withdrawn.
   *
   * `MediaObject`'s envelope is guarded, so a regression that stops
   * this read composing answers 500 at the envelope rather than returning too
   * much. That is why the first test pins the composer call itself.
   */
  describe('list', () => {
    beforeEach(() => {
      db.mediaObject.findMany.mockResolvedValue([]);
      db.mediaObject.count.mockResolvedValue(0);
    });

    it("asks the composer for its where clause, declaring the caller's own media", async () => {
      await service.list(paginationQuery({ limit: 10 }));

      expect(compose).toHaveBeenCalledWith(ResourceType.MediaObject, Action.read, { ownerId: MOCK_ACTING_USER_ID });
    });

    // Asking is not enough: the query has to use the answer. The ceiling stays
    // ANDed in, because for an `apiKey` actor it carries the key ∩ owner floor.
    it('queries with the composed clause, the ceiling clipping its scope rather than supplying it', async () => {
      await service.list(paginationQuery({ limit: 10 }));

      expect(ability.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.MediaObject, Action.read);
      expect(db.mediaObject.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { ownerId: MOCK_ACTING_USER_ID, AND: [MOCK_RESOURCE_CONDITION] } }),
      );
    });

    // #372: one snapshot for rows and count, and the count has to see the same
    // clause, or `total` describes a set the caller is not paged through.
    it('counts through the same where as the rows, in one REPEATABLE READ transaction', async () => {
      db.mediaObject.count.mockResolvedValue(9);

      const page = await service.list(paginationQuery({ limit: 10 }));

      const [findManyArgs] = db.mediaObject.findMany.mock.calls[0] as [{ where: unknown }];
      expect(db.mediaObject.count).toHaveBeenCalledWith({ where: findManyArgs.where });
      expect(page).toEqual({ rows: [], total: 9 });

      const { operations, options } = batchTransactionCall(db);
      expect(operations).toHaveLength(2);
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    });

    // PROVISIONAL (#395). "My media" has no meaning for an actor with no user
    // behind it, and the refusal must stay one: an empty page would tell a
    // client it owns nothing. Before #514 such an actor received whatever its
    // ceiling admitted.
    it('refuses an actor kind with no user behind it rather than answering an empty page', async () => {
      ability.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      const rejection: unknown = await service.list(paginationQuery({ limit: 10 })).catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.access'));
      expect(db.mediaObject.findMany).not.toHaveBeenCalled();
    });
  });
});
