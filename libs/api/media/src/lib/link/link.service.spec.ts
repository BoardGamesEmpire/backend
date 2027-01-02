import { Action, Prisma, ResourceType } from '@bge/database';
import { AbilityService } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb, MOCK_RESOURCE_CONDITION } from '@bge/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { MediaLinkService } from './link.service';

describe('MediaLinkService', () => {
  let service: MediaLinkService;
  let db: MockDatabaseService;
  let ability: MockAbilityService;

  beforeEach(async () => {
    ability = createMockAbilityService();
    const ctx = await createTestingModuleWithDb({
      providers: [MediaLinkService, { provide: AbilityService, useValue: ability }],
    });
    db = ctx.db;
    service = ctx.module.get(MediaLinkService);

    db.$transaction.mockImplementation((cb) => cb(db));
    db.media.createMany.mockResolvedValue({ count: 1 } as never);
    db.media.findUniqueOrThrow.mockResolvedValue({ id: 'media-1' } as never);
  });

  describe('assertSubjectReadable', () => {
    it('reads the subject through the client it is given, under the caller’s read conditions', async () => {
      // A contribution checks its subject inside its own transaction.
      const tx = { game: { findUnique: jest.fn().mockResolvedValue({ id: 'g1' }) } };

      await service.assertSubjectReadable(ResourceType.Game, 'g1', tx as unknown as Prisma.TransactionClient);

      expect(tx.game.findUnique).toHaveBeenCalledWith({
        where: { id: 'g1', AND: [MOCK_RESOURCE_CONDITION] },
        select: { id: true },
      });
      expect(ability.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Game, Action.read);
      expect(db.game.findUnique).not.toHaveBeenCalled();
    });

    it('forbids a subject the caller cannot read, whether or not it exists', async () => {
      const tx = { game: { findUnique: jest.fn().mockResolvedValue(null) } };

      await expect(
        service.assertSubjectReadable(ResourceType.Game, 'g1', tx as unknown as Prisma.TransactionClient),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('attach', () => {
    // Default happy-path wiring; individual tests override as needed.
    beforeEach(() => {
      db.mediaObject.findUnique
        .mockResolvedValueOnce({ id: 'mo1' } as never) // update-access check
        .mockResolvedValueOnce({ mimeType: 'image/png' } as never); // attachWithin mime read
      db.game.findUnique.mockResolvedValue({ id: 'g1' } as never); // subject-update access
      db.gameImage.create.mockResolvedValue({ id: 'gi1' } as never);
    });

    it('rejects when the caller cannot update the media object', async () => {
      db.mediaObject.findUnique.mockReset().mockResolvedValueOnce(null);
      await expect(service.attach('mo1', { subjectType: ResourceType.Game, subjectId: 'g1' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('forbids attaching when the caller cannot read the subject', async () => {
      db.game.findUnique.mockResolvedValue(null);
      await expect(service.attach('mo1', { subjectType: ResourceType.Game, subjectId: 'g1' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(ability.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Game, Action.read);
    });

    it('rejects an unsupported subject type with 400', async () => {
      await expect(
        service.attach('mo1', { subjectType: ResourceType.Notification, subjectId: 'x' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a non-linkable media kind (video)', async () => {
      db.mediaObject.findUnique
        .mockReset()
        .mockResolvedValueOnce({ id: 'mo1' } as never)
        .mockResolvedValueOnce({ mimeType: 'video/mp4' } as never);
      await expect(service.attach('mo1', { subjectType: ResourceType.Game, subjectId: 'g1' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('upserts on (game, media) and applies only the provided context', async () => {
      db.game.findUnique.mockResolvedValue({ id: 'g1' } as never);
      db.gameImage.upsert.mockResolvedValue({ id: 'gi1' } as never);

      const result = await service.attach('mo1', {
        subjectType: ResourceType.Game,
        subjectId: 'g1',
        context: { isCover: true },
      });

      expect(db.gameImage.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { gameId_mediaId: { gameId: 'g1', mediaId: 'media-1' } },
          create: expect.objectContaining({ mediaId: 'media-1', gameId: 'g1', isCover: true }),
          update: { isCover: true },
        }),
      );
      expect(result).toMatchObject({ attachmentId: 'gi1' });
    });

    it('re-attach with no context updates nothing (idempotent)', async () => {
      db.game.findUnique.mockResolvedValue({ id: 'g1' } as never);
      db.gameImage.upsert.mockResolvedValue({ id: 'gi1' } as never);

      await service.attach('mo1', { subjectType: ResourceType.Game, subjectId: 'g1' });
      expect(db.gameImage.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: {} }));
    });
  });

  describe('attachWithin (contribution path — no subject-auth)', () => {
    it('ensures the Media row with an insert that skips a conflict, so a concurrent first attach shares it (#2135)', async () => {
      // A read-then-insert upsert lets two first attaches both insert, and the
      // second's unique violation aborts the caller's transaction.
      db.mediaObject.findUnique.mockResolvedValue({ mimeType: 'image/png' } as never);
      db.gameImage.upsert.mockResolvedValue({ id: 'gi1' } as never);

      const result = await service.attachWithin(db as never, 'mo1', {
        subjectType: ResourceType.Game,
        subjectId: 'g1',
        presentation: { altText: 'A box cover' },
      });

      expect(db.media.createMany).toHaveBeenCalledWith({
        data: [{ mediaObjectId: 'mo1', title: null, caption: null, altText: 'A box cover', thumbnailUrl: null }],
        skipDuplicates: true,
      });
      expect(db.media.upsert).not.toHaveBeenCalled();
      expect(db.media.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { mediaObjectId: 'mo1' },
        select: { id: true },
      });
      expect(result).toMatchObject({ mediaId: 'media-1', attachmentId: 'gi1' });
    });

    it('maps a missing subject (FK violation) to NotFound', async () => {
      db.mediaObject.findUnique.mockResolvedValue({ mimeType: 'image/png' } as never);
      db.gameImage.upsert.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('fk', { code: 'P2003', clientVersion: '7' }),
      );
      await expect(
        service.attachWithin(db as never, 'mo1', { subjectType: ResourceType.Game, subjectId: 'nope' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('detach', () => {
    beforeEach(() => {
      db.mediaObject.findUnique.mockResolvedValue({ mimeType: 'image/png', media: { id: 'media-1' } } as never);
      db.game.findUnique.mockResolvedValue({ id: 'g1' } as never);
    });

    it('removes the join rows via the resolved handler', async () => {
      db.gameImage.deleteMany.mockResolvedValue({ count: 1 } as never);
      await expect(service.detach('mo1', { subjectType: ResourceType.Game, subjectId: 'g1' })).resolves.toEqual({
        removed: 1,
      });
    });

    it('forbids detaching when the caller cannot update the subject', async () => {
      db.game.findUnique.mockResolvedValue(null);
      await expect(service.detach('mo1', { subjectType: ResourceType.Game, subjectId: 'g1' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('is a no-op when the object was never attached', async () => {
      db.mediaObject.findUnique.mockResolvedValue({ mimeType: 'image/png', media: null } as never);
      await expect(service.detach('mo1', { subjectType: ResourceType.Game, subjectId: 'g1' })).resolves.toEqual({
        removed: 0,
      });
    });
  });
});
