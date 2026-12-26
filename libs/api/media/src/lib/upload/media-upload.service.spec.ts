import type { MediaUpload } from '@bge/database';
import { MediaUploadProtocol, QuotaScope, ResourceType } from '@bge/database';
import { CodedHttpException } from '@bge/i18n';
import { AbilityService } from '@bge/permissions';
import type { QuotaCheckResult } from '@bge/quota';
import { QuotaExceededException, QuotaService } from '@bge/quota';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  createMockAbilityService,
  createMockDatabaseService,
  createTestingModuleWithDb,
  MOCK_ACTING_USER_ID,
  rawQueryText,
} from '@bge/testing';
import { BadRequestException, ForbiddenException, UnsupportedMediaTypeException } from '@nestjs/common';
import { Http } from '@status/codes';
import { MediaLinkService } from '../link/link.service';
import type { MediaUploadLimits } from './media-upload-settings';
import { MediaUploadSettings } from './media-upload-settings';
import { MediaUploadService, uploadNotFound } from './media-upload.service';
import { UploadStaging } from './upload-staging';

const MiB = 1024n * 1024n;
const HOUR_MS = 60 * 60 * 1000;

const limits: MediaUploadLimits = {
  idleExpiryMs: 24 * HOUR_MS,
  maxMultipartBytes: 50n * MiB,
  maxOpenUploadsPerUser: 3,
  maxUploadBytes: 1024n * MiB,
};

const allowed: QuotaCheckResult = {
  allowed: true,
  scope: null,
  currentUsage: null,
  limit: null,
  softOverage: false,
  constraints: [],
  softOverages: [],
};

const params = {
  protocol: MediaUploadProtocol.Multipart,
  declaredBytes: 1000n,
  mimeType: 'image/png',
  originalName: 'cat.png',
};

function uploadRow(overrides: Partial<MediaUpload> = {}): MediaUpload {
  return {
    id: 'upload1',
    uploaderId: MOCK_ACTING_USER_ID,
    protocol: MediaUploadProtocol.Multipart,
    declaredBytes: 1000n,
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

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: unknown) => error,
  );
}

describe('MediaUploadService (#1251)', () => {
  let service: MediaUploadService;
  let db: MockDatabaseService;
  let tx: MockDatabaseService;
  let ability: MockAbilityService;
  let quota: jest.Mocked<Pick<QuotaService, 'check'>>;
  let settings: jest.Mocked<Pick<MediaUploadSettings, 'read'>>;
  let mediaLink: jest.Mocked<Pick<MediaLinkService, 'assertSubjectReadable' | 'canLink'>>;
  let staging: jest.Mocked<Pick<UploadStaging, 'remove'>>;
  let order: string[];

  beforeEach(async () => {
    order = [];
    ability = createMockAbilityService();
    quota = { check: jest.fn().mockResolvedValue(allowed) };
    settings = { read: jest.fn().mockResolvedValue(limits) };
    mediaLink = {
      assertSubjectReadable: jest.fn().mockResolvedValue(undefined),
      canLink: jest.fn().mockReturnValue(true),
    };
    staging = { remove: jest.fn().mockResolvedValue(undefined) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        MediaUploadService,
        { provide: AbilityService, useValue: ability },
        { provide: QuotaService, useValue: quota },
        { provide: MediaUploadSettings, useValue: settings },
        { provide: MediaLinkService, useValue: mediaLink },
        { provide: UploadStaging, useValue: staging },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(MediaUploadService);

    // The transaction client is its own mock, so a statement that ran on the
    // service's plain client instead shows up as a call on `db`.
    tx = createMockDatabaseService();
    db.$transaction.mockImplementation((fn) => fn(tx));
    tx.$executeRaw.mockImplementation((async (...args: unknown[]) => {
      order.push(`lock:${rawQueryText(args[0])}`);
      return 0;
    }) as never);
    tx.mediaUpload.aggregate.mockImplementation((async () => {
      order.push('aggregate');
      return { _count: { _all: 0 }, _sum: { declaredBytes: null } };
    }) as never);
    tx.mediaUpload.create.mockImplementation((async (args: { data: MediaUpload }) => {
      order.push('create');
      return uploadRow(args.data);
    }) as never);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('open', () => {
    it('refuses a type the server does not take with 415, before any write (#1251)', async () => {
      const error = await refusal(service.open({ ...params, mimeType: 'image/svg+xml' }));

      expect(error).toBeInstanceOf(UnsupportedMediaTypeException);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('refuses a multipart upload over 50 MiB with 413 UPLOAD_TOO_LARGE, naming the limit (#1251)', async () => {
      const error = await refusal(service.open({ ...params, declaredBytes: 50n * MiB + 1n }));

      expect(error).toBeInstanceOf(CodedHttpException);
      expect((error as CodedHttpException).getStatus()).toBe(Http.PayloadTooLarge);
      expect((error as CodedHttpException).code).toBe('UPLOAD_TOO_LARGE');
      expect(JSON.stringify((error as CodedHttpException).getResponse())).toContain(String(50n * MiB));
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('takes a multipart upload of exactly the ceiling (#1251)', async () => {
      await expect(service.open({ ...params, declaredBytes: 50n * MiB })).resolves.toMatchObject({
        declaredBytes: 50n * MiB,
      });
    });

    it('holds a multipart upload to the size setting when it is below 50 MiB (#1251)', async () => {
      settings.read.mockResolvedValue({ ...limits, maxMultipartBytes: 2n * MiB, maxUploadBytes: 2n * MiB });

      const error = await refusal(service.open({ ...params, declaredBytes: 2n * MiB + 1n }));

      expect((error as CodedHttpException).code).toBe('UPLOAD_TOO_LARGE');
    });

    it('refuses a contribution to a subject the type cannot attach to, with 400 (#1251)', async () => {
      mediaLink.canLink.mockReturnValue(false);

      const error = await refusal(
        service.open({ ...params, contribution: { subjectType: ResourceType.Event, subjectId: 'e1' } }),
      );

      expect(error).toBeInstanceOf(BadRequestException);
      expect(mediaLink.canLink).toHaveBeenCalledWith('image/png', ResourceType.Event);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    // A mistyped or private subject is refused before the client sends the
    // file, not once every byte has arrived (#62).
    it('refuses a contribution to a subject the uploader cannot read before opening the upload', async () => {
      mediaLink.assertSubjectReadable.mockRejectedValue(new ForbiddenException());

      const error = await refusal(
        service.open({ ...params, contribution: { subjectType: ResourceType.Game, subjectId: 'g-typo' } }),
      );

      expect(error).toBeInstanceOf(ForbiddenException);
      expect(mediaLink.assertSubjectReadable).toHaveBeenCalledWith(ResourceType.Game, 'g-typo');
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('does not look up a subject for an upload that contributes to none', async () => {
      await service.open(params);

      expect(mediaLink.assertSubjectReadable).not.toHaveBeenCalled();
    });

    it('refuses the fourth open while three uploads are in progress with 409 UPLOAD_TOO_MANY_OPEN (#1251)', async () => {
      tx.mediaUpload.aggregate.mockResolvedValue({ _count: { _all: 3 }, _sum: { declaredBytes: 3000n } } as never);

      const error = await refusal(service.open(params));

      expect(error).toBeInstanceOf(CodedHttpException);
      expect((error as CodedHttpException).getStatus()).toBe(Http.Conflict);
      expect((error as CodedHttpException).code).toBe('UPLOAD_TOO_MANY_OPEN');
      expect(JSON.stringify((error as CodedHttpException).getResponse())).toContain('"max":3');
      expect(tx.mediaUpload.create).not.toHaveBeenCalled();
    });

    it('takes the third open while two are in progress (#1251)', async () => {
      tx.mediaUpload.aggregate.mockResolvedValue({ _count: { _all: 2 }, _sum: { declaredBytes: 2000n } } as never);

      await expect(service.open(params)).resolves.toMatchObject({ uploaderId: MOCK_ACTING_USER_ID });
    });

    // Expired rows wait for the sweep; they must not hold a slot meanwhile.
    it("counts only the uploader's uploads that have not expired (#1251)", async () => {
      jest.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });

      await service.open(params);

      expect(tx.mediaUpload.aggregate).toHaveBeenCalledWith({
        where: { uploaderId: MOCK_ACTING_USER_ID, expiresAt: { gt: new Date('2026-12-18T12:00:00Z') } },
        _count: { _all: true },
        _sum: { declaredBytes: true },
      });
    });

    // An open may wait on the lock behind another. An upload that expires
    // during the wait no longer holds a slot, so the clock is read after it.
    it('reads the clock once it holds the lock, for the count and the new expiry (#1251)', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });
      tx.$executeRaw.mockImplementation((async () => {
        jest.setSystemTime(new Date('2026-12-18T12:00:04Z'));
        return 0;
      }) as never);

      await service.open(params);

      expect(tx.mediaUpload.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { uploaderId: MOCK_ACTING_USER_ID, expiresAt: { gt: new Date('2026-12-18T12:00:04Z') } },
        }),
      );
      expect(tx.mediaUpload.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ expiresAt: new Date('2026-12-19T12:00:04Z') }),
      });
    });

    // The bytes still on their way count as used: three 1 GiB uploads opened
    // at once must not each pass a quota that has room for only one.
    // The check reads on the transaction's own connection: taking a second
    // pooled connection while the lock's is held can exhaust the pool (#1251).
    it('asks the quota, on the transaction, for the declared size plus every upload still in progress (#1251)', async () => {
      tx.mediaUpload.aggregate.mockResolvedValue({ _count: { _all: 2 }, _sum: { declaredBytes: 5000n } } as never);

      await service.open({ ...params, declaredBytes: 1000n });

      expect(quota.check).toHaveBeenCalledWith('storage_bytes', 6000n, { userId: MOCK_ACTING_USER_ID }, tx);
    });

    it('refuses an upload over the hard storage quota with the quota exception (#1251)', async () => {
      quota.check.mockResolvedValue({
        allowed: false,
        scope: QuotaScope.User,
        limit: 10_000n,
        currentUsage: 9_500n,
        period: null,
        nextPlaceAt: null,
        softOverage: false,
        constraints: [],
        softOverages: [],
      });

      const error = await refusal(service.open(params));

      expect(error).toBeInstanceOf(QuotaExceededException);
      expect(tx.mediaUpload.create).not.toHaveBeenCalled();
    });

    // Two opens at the cap edge: the per-uploader lock serializes them, so the
    // second counts the first's row. The lock must be taken before the count,
    // and both, with the insert, on the transaction client that holds it.
    it("takes the uploader's lock before counting, all on the transaction client (#1251)", async () => {
      await service.open(params);

      expect(order).toEqual([expect.stringMatching(/^lock:/), 'aggregate', 'create']);
      expect(order[0]).toContain('pg_advisory_xact_lock(hashtextextended(');
      expect(tx.$executeRaw.mock.calls[0]).toContain(`media-upload:${MOCK_ACTING_USER_ID}`);
      expect(db.$executeRaw).not.toHaveBeenCalled();
      expect(db.mediaUpload.aggregate).not.toHaveBeenCalled();
      expect(db.mediaUpload.create).not.toHaveBeenCalled();
    });

    it('inserts the row with a fresh id, the uploader and an expiry one idle window ahead (#1251)', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });

      const row = await service.open({
        ...params,
        contribution: { subjectType: ResourceType.Game, subjectId: 'g1', category: 'rulebook' },
      });

      expect(tx.mediaUpload.create).toHaveBeenCalledWith({
        data: {
          id: expect.stringMatching(/^[a-z][0-9a-z]{23}$/),
          uploaderId: MOCK_ACTING_USER_ID,
          protocol: MediaUploadProtocol.Multipart,
          declaredBytes: 1000n,
          mimeType: 'image/png',
          originalName: 'cat.png',
          contributeSubjectType: ResourceType.Game,
          contributeSubjectId: 'g1',
          contributeCategory: 'rulebook',
          expiresAt: new Date('2026-12-19T12:00:00Z'),
        },
      });
      expect(row.uploaderId).toBe(MOCK_ACTING_USER_ID);
    });
  });

  describe('touch', () => {
    it('moves the expiry one idle window past now and returns it (#1251)', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });
      db.mediaUpload.updateMany.mockResolvedValue({ count: 1 } as never);

      await expect(service.touch('upload1')).resolves.toEqual(new Date('2026-12-19T12:00:00Z'));
      expect(db.mediaUpload.updateMany).toHaveBeenCalledWith({
        where: { id: 'upload1', expiresAt: { gt: new Date('2026-12-18T12:00:00Z') } },
        data: { expiresAt: new Date('2026-12-19T12:00:00Z') },
      });
    });

    // Its slot may have gone to another upload since, so reviving it would put
    // its uploader over the cap on open uploads (#62).
    it('renews nothing for an upload that has expired or is gone, and says so (#62)', async () => {
      db.mediaUpload.updateMany.mockResolvedValue({ count: 0 } as never);

      await expect(service.touch('upload1')).resolves.toBeNull();
    });
  });

  describe('findOwn', () => {
    it("returns the actor's own upload (#1251)", async () => {
      db.mediaUpload.findFirst.mockResolvedValue(uploadRow() as never);

      await expect(service.findOwn('upload1')).resolves.toMatchObject({ id: 'upload1' });
      expect(db.mediaUpload.findFirst).toHaveBeenCalledWith({
        where: { id: 'upload1', uploaderId: MOCK_ACTING_USER_ID },
      });
    });

    // Another user's upload answers exactly as a missing one does, so an id
    // tells a caller nothing about uploads that are not theirs.
    it("answers another user's upload with 404, as for a missing one (#1251)", async () => {
      db.mediaUpload.findFirst.mockResolvedValue(null as never);

      const error = await refusal(service.findOwn('someone-elses'));

      expect(error).toBeInstanceOf(CodedHttpException);
      expect((error as CodedHttpException).getStatus()).toBe(Http.NotFound);
      expect((error as CodedHttpException).code).toBe('UPLOAD_NOT_FOUND');
    });
  });

  describe('discard', () => {
    it('deletes the row and its staged file (#1251)', async () => {
      db.mediaUpload.deleteMany.mockResolvedValue({ count: 1 } as never);

      await service.discard('upload1');

      expect(db.mediaUpload.deleteMany).toHaveBeenCalledWith({ where: { id: 'upload1' } });
      expect(staging.remove).toHaveBeenCalledWith('upload1');
    });

    it('removes the staged file when the row is already gone (#1251)', async () => {
      db.mediaUpload.deleteMany.mockResolvedValue({ count: 0 } as never);

      await service.discard('upload1');

      expect(staging.remove).toHaveBeenCalledWith('upload1');
    });
  });

  describe('abandon', () => {
    it('deletes a row no finalize has claimed, and its staged file (#1252)', async () => {
      db.mediaUpload.deleteMany.mockResolvedValue({ count: 1 } as never);

      await service.abandon('upload1');

      expect(db.mediaUpload.deleteMany).toHaveBeenCalledWith({ where: { id: 'upload1', targetDriverKey: null } });
      expect(staging.remove).toHaveBeenCalledWith('upload1');
    });

    // A refused finalize abandons its upload. If another finalize claimed it
    // meanwhile, the row is that finalize's locator for its bytes and the
    // staged file what it is reading, so both stay (#1251).
    it('leaves a claimed row and its staged file alone (#1251)', async () => {
      db.mediaUpload.deleteMany.mockResolvedValue({ count: 0 } as never);

      await service.abandon('upload1');

      expect(staging.remove).not.toHaveBeenCalled();
    });
  });

  describe('lockUploaderWithin', () => {
    it("takes a transaction lock on the uploader's uploads, on the client it is given (#1251)", async () => {
      await service.lockUploaderWithin(tx as never, 'uploader1');

      expect(order).toEqual([expect.stringContaining('pg_advisory_xact_lock(hashtextextended(')]);
      expect(tx.$executeRaw.mock.calls[0]).toContain('media-upload:uploader1');
      expect(db.$executeRaw).not.toHaveBeenCalled();
    });
  });

  describe('completeWithin', () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });
    });

    // The sweep takes only expired rows and this only unexpired ones, so a
    // sweep still deleting an upload's bytes never deletes committed media's.
    it('deletes the row of an unexpired upload, on the client it is given (#1252)', async () => {
      tx.mediaUpload.deleteMany.mockResolvedValue({ count: 1 } as never);

      await service.completeWithin(tx as never, 'upload1');

      expect(tx.mediaUpload.deleteMany).toHaveBeenCalledWith({
        where: { id: 'upload1', expiresAt: { gt: new Date('2026-12-18T12:00:00Z') } },
      });
      expect(db.mediaUpload.deleteMany).not.toHaveBeenCalled();
    });

    it('refuses with 404 UPLOAD_NOT_FOUND an upload that expired or was swept (#1252)', async () => {
      tx.mediaUpload.deleteMany.mockResolvedValue({ count: 0 } as never);

      const error = await refusal(service.completeWithin(tx as never, 'upload1'));

      expect(error).toBeInstanceOf(CodedHttpException);
      expect((error as CodedHttpException).getStatus()).toBe(Http.NotFound);
      expect((error as CodedHttpException).code).toBe('UPLOAD_NOT_FOUND');
    });
  });

  describe('claim', () => {
    const locator = { driverSlug: 'localdisk', driverKey: `users/${MOCK_ACTING_USER_ID}/upload1` };

    beforeEach(() => {
      jest.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });
    });

    // Written only where no locator is set yet, and only while the upload is
    // unexpired; a claim keeps it from expiring for one idle window, so the
    // sweep can't take it while its bytes are written (#1251, #1252).
    it('records the locator on an unclaimed, unexpired upload, and renews its expiry (#1252)', async () => {
      db.mediaUpload.updateMany.mockResolvedValue({ count: 1 } as never);

      await service.claim(uploadRow(), locator);

      expect(db.mediaUpload.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'upload1',
          uploaderId: MOCK_ACTING_USER_ID,
          targetDriverKey: null,
          expiresAt: { gt: new Date('2026-12-18T12:00:00Z') },
        },
        data: {
          targetDriverSlug: 'localdisk',
          targetDriverKey: locator.driverKey,
          claimId: expect.any(String),
          expiresAt: new Date('2026-12-19T12:00:00Z'),
        },
      });
    });

    // Every finalize of an upload names the same locator, so only the id tells
    // one claim from the next (#62).
    it('claims under a new id each time, and answers it (#62)', async () => {
      db.mediaUpload.updateMany.mockResolvedValue({ count: 1 } as never);

      const first = await service.claim(uploadRow(), locator);
      const second = await service.claim(uploadRow(), locator);

      expect(first.id).not.toBe(second.id);
      expect(db.mediaUpload.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ claimId: second.id, expiresAt: second.expiresAt }) }),
      );
    });

    it('refuses with 409 UPLOAD_ALREADY_FINISHING when another finalize holds the upload (#1251)', async () => {
      db.mediaUpload.updateMany.mockResolvedValue({ count: 0 } as never);
      db.mediaUpload.findUnique.mockResolvedValue({
        targetDriverKey: 'users/u/other',
        expiresAt: new Date('2026-12-18T12:00:01Z'),
      } as never);

      const error = await refusal(service.claim(uploadRow(), locator));

      expect(error).toBeInstanceOf(CodedHttpException);
      expect((error as CodedHttpException).getStatus()).toBe(Http.Conflict);
      expect((error as CodedHttpException).code).toBe('UPLOAD_ALREADY_FINISHING');
    });

    // An expired upload is the sweep's, which may be deleting it as this runs.
    it.each([
      ['has expired', { targetDriverKey: null, expiresAt: new Date('2026-12-18T12:00:00Z') }],
      ['was claimed, then expired', { targetDriverKey: 'users/u/other', expiresAt: new Date('2026-12-18T12:00:00Z') }],
      ['is gone', null],
    ])('refuses with 404 UPLOAD_NOT_FOUND an upload that %s (#1252)', async (_state, current) => {
      db.mediaUpload.updateMany.mockResolvedValue({ count: 0 } as never);
      db.mediaUpload.findUnique.mockResolvedValue(current as never);

      const error = await refusal(service.claim(uploadRow(), locator));

      expect(error).toBeInstanceOf(CodedHttpException);
      expect((error as CodedHttpException).getStatus()).toBe(Http.NotFound);
      expect((error as CodedHttpException).code).toBe('UPLOAD_NOT_FOUND');
    });
  });

  describe('release', () => {
    it('clears only the claim it is given, keeping the row and its staged file (#62)', async () => {
      db.mediaUpload.updateMany.mockResolvedValue({ count: 1 } as never);

      await service.release('upload1', { id: 'claimA', expiresAt: new Date('2026-12-19T12:00:00Z') });

      expect(db.mediaUpload.updateMany).toHaveBeenCalledWith({
        where: { id: 'upload1', claimId: 'claimA' },
        data: { targetDriverSlug: null, targetDriverKey: null, claimId: null },
      });
      expect(staging.remove).not.toHaveBeenCalled();
    });
  });

  // The outage that stopped a finalize usually outlasts it, so the release
  // fails too, and the upload would stay claimed until it expired (#62).
  describe('releaseOwed', () => {
    const locator = { driverSlug: 'local', driverKey: 'users/u1/upload1' };
    const down = new Error('database down');
    const claimA = { id: 'claimA', expiresAt: new Date('2026-12-19T12:00:00Z') };
    const claimedBy = (claimId: string) =>
      uploadRow({
        protocol: MediaUploadProtocol.Tus,
        targetDriverSlug: 'local',
        targetDriverKey: 'users/u1/upload1',
        claimId,
      });

    beforeEach(() => {
      jest.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });
    });

    it('gives back a claim whose release failed, once (#62)', async () => {
      db.mediaUpload.updateMany.mockRejectedValueOnce(down).mockResolvedValue({ count: 1 } as never);
      await expect(service.release('upload1', claimA)).rejects.toBe(down);

      await expect(service.releaseOwed(claimedBy('claimA'))).resolves.toBe(true);

      expect(db.mediaUpload.updateMany).toHaveBeenCalledTimes(2);
      expect(db.mediaUpload.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'upload1', claimId: 'claimA' },
        data: { targetDriverSlug: null, targetDriverKey: null, claimId: null },
      });
      await expect(service.releaseOwed(claimedBy('claimA'))).resolves.toBe(false);
    });

    it('stays owed while the database is still down (#62)', async () => {
      db.mediaUpload.updateMany
        .mockRejectedValueOnce(down)
        .mockRejectedValueOnce(down)
        .mockResolvedValue({ count: 1 } as never);
      await expect(service.release('upload1', claimA)).rejects.toBe(down);

      await expect(service.releaseOwed(claimedBy('claimA'))).rejects.toBe(down);

      await expect(service.releaseOwed(claimedBy('claimA'))).resolves.toBe(true);
    });

    it('leaves the claim of a finalize still in progress alone (#62)', async () => {
      db.mediaUpload.updateMany.mockResolvedValue({ count: 1 } as never);
      const claim = await service.claim(claimedBy('none'), locator);
      db.mediaUpload.updateMany.mockClear();

      await expect(service.releaseOwed(claimedBy(claim.id))).resolves.toBe(false);

      expect(db.mediaUpload.updateMany).not.toHaveBeenCalled();
    });

    // The release may have landed with only its answer lost, and another
    // finalize may have claimed the upload before the failure is known. That
    // claim is not the one owed.
    it("doesn't take another finalize's claim for the one it owes (#62)", async () => {
      db.mediaUpload.updateMany.mockRejectedValueOnce(down);
      await expect(service.release('upload1', claimA)).rejects.toBe(down);
      db.mediaUpload.updateMany.mockClear();

      await expect(service.releaseOwed(claimedBy('claimB'))).resolves.toBe(false);

      expect(db.mediaUpload.updateMany).not.toHaveBeenCalled();
    });

    it('answers that nothing was given back when the claim changed since the row was read (#62)', async () => {
      db.mediaUpload.updateMany.mockRejectedValueOnce(down).mockResolvedValue({ count: 0 } as never);
      await expect(service.release('upload1', claimA)).rejects.toBe(down);

      await expect(service.releaseOwed(claimedBy('claimA'))).resolves.toBe(false);
    });

    // A second request can read the upload before the first one's claim, then
    // be refused by it. The first claim's release must outlive that.
    it.each([
      ['is refused', () => db.mediaUpload.updateMany.mockResolvedValueOnce({ count: 0 } as never)],
      ['fails', () => db.mediaUpload.updateMany.mockRejectedValueOnce(down)],
    ])('stays owed when a later claim %s (#62)', async (_outcome, answer) => {
      db.mediaUpload.updateMany.mockRejectedValueOnce(down);
      await expect(service.release('upload1', claimA)).rejects.toBe(down);
      answer();
      db.mediaUpload.findUnique.mockResolvedValue(null);
      await refusal(service.claim(uploadRow({ protocol: MediaUploadProtocol.Tus }), locator));
      db.mediaUpload.updateMany.mockResolvedValue({ count: 1 } as never);

      await expect(service.releaseOwed(claimedBy('claimA'))).resolves.toBe(true);
    });

    // The claim may have landed with only its answer lost. Nothing was put
    // under it, so it is given back like one whose release failed.
    it('gives back a claim whose own answer was lost (#62)', async () => {
      db.mediaUpload.updateMany.mockRejectedValueOnce(down).mockResolvedValue({ count: 1 } as never);
      await expect(service.claim(uploadRow({ protocol: MediaUploadProtocol.Tus }), locator)).rejects.toBe(down);
      const { claimId } = db.mediaUpload.updateMany.mock.calls[0][0].data as { claimId: string };

      await expect(service.releaseOwed(claimedBy(claimId))).resolves.toBe(true);
    });

    // An upload whose client never comes back would otherwise leave its claim
    // here until the api restarts. Once the claim expires the upload is the
    // sweep's, and no request reaches it (#62).
    it('forgets an owed claim that has expired when it next owes one, keeping the rest (#62)', async () => {
      const claimB = { id: 'claimB', expiresAt: new Date('2026-12-20T12:00:00Z') };
      const claimC = { id: 'claimC', expiresAt: new Date('2026-12-20T13:00:00Z') };
      db.mediaUpload.updateMany.mockRejectedValue(down);
      jest.setSystemTime(new Date('2026-12-18T12:00:00Z'));
      await expect(service.release('upload1', claimA)).rejects.toBe(down);
      await expect(service.release('upload2', claimB)).rejects.toBe(down);

      jest.setSystemTime(new Date('2026-12-19T12:00:00Z'));
      await expect(service.release('upload3', claimC)).rejects.toBe(down);
      db.mediaUpload.updateMany.mockResolvedValue({ count: 1 } as never);

      await expect(service.releaseOwed(claimedBy('claimA'))).resolves.toBe(false);
      await expect(service.releaseOwed(claimedBy('claimB'))).resolves.toBe(true);
      await expect(service.releaseOwed(claimedBy('claimC'))).resolves.toBe(true);
    });
  });

  describe('uploadNotFound', () => {
    it('is the coded 404 every upload route answers for a missing upload (#62)', () => {
      const error = uploadNotFound();

      expect(error.getStatus()).toBe(Http.NotFound);
      expect(error.getResponse()).toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
    });
  });
});
