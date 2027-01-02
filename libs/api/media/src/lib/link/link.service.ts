import { Action, DatabaseService, Prisma, ResourceType, isPrismaForeignKeyConstraintError } from '@bge/database';
import { t } from '@bge/i18n';
import type { ModelResourceType } from '@bge/permissions';
import { AbilityService } from '@bge/permissions';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { linkKey, mediaKindForMime } from '../constants/media-link.constants';
import type { AttachContext } from './link.registry';
import { LINK_HANDLERS } from './link.registry';

export interface AttachTarget {
  context?: AttachContext;
  presentation?: { altText?: string; caption?: string; thumbnailUrl?: string; title?: string };
  subjectId: string;
  subjectType: ModelResourceType;
}

export interface LinkResult {
  attachmentId: string;
  mediaId: string;
  subjectId: string;
  subjectType: ModelResourceType;
}

@Injectable()
export class MediaLinkService {
  constructor(
    private readonly db: DatabaseService,
    private readonly ability: AbilityService,
  ) {}

  /** True if a media of this mime can attach to this subject (used to reject
   *  un-approvable contributions up front). */
  canLink(mimeType: string, subjectType: ModelResourceType): boolean {
    const kind = mediaKindForMime(mimeType);
    return kind !== null && LINK_HANDLERS[linkKey(subjectType, kind)] !== undefined;
  }

  /** Endpoint path: enforces the caller can update the specific object, then attaches. */
  async attach(mediaObjectId: string, target: AttachTarget): Promise<LinkResult> {
    const accessible = await this.db.mediaObject.findUnique({
      where: {
        id: mediaObjectId,
        // eslint-disable-next-line no-restricted-syntax -- single-row pre-read for a write by id, not a collection read
        AND: this.ability.getCurrentResourceConditions(ResourceType.MediaObject, Action.update),
      },
      select: { id: true },
    });
    if (!accessible) {
      throw new NotFoundException(t('errors.media_object.not_found', { id: mediaObjectId }));
    }

    await this.assertSubjectReadable(target.subjectType, target.subjectId);
    return this.db.$transaction((tx) => this.attachWithin(tx, mediaObjectId, target));
  }

  /**
   * Access-neutral primitive. Ensures the presentation Media row exists, then
   * dispatches to the right join table. Runs inside a caller-supplied transaction
   * so the contribution-approval flip + link commit atomically.
   */
  async attachWithin(tx: Prisma.TransactionClient, mediaObjectId: string, target: AttachTarget): Promise<LinkResult> {
    const media = await tx.mediaObject.findUnique({ where: { id: mediaObjectId }, select: { mimeType: true } });
    if (!media) {
      throw new NotFoundException(t('errors.media_object.not_found', { id: mediaObjectId }));
    }

    const kind = mediaKindForMime(media.mimeType);
    if (!kind) {
      throw new BadRequestException(t('errors.media_link.not_linkable', { mimeType: media.mimeType }));
    }

    const handler = LINK_HANDLERS[linkKey(target.subjectType, kind)];
    if (!handler) {
      throw new BadRequestException(
        t('errors.media_link.cannot_attach_kind', { kind, subjectType: target.subjectType }),
      );
    }

    // Not an `upsert`: with nothing to update, Prisma reads and then inserts,
    // so two first attaches of one object at once both find no row and the
    // second fails on `media_object_id`, aborting the caller's transaction
    // (#2135). `ON CONFLICT DO NOTHING` waits for the other insert and skips
    // its own, and the read after it sees the committed row, so both attaches
    // share one row with the first one's presentation. That read relies on
    // READ COMMITTED, which every caller uses: under REPEATABLE READ or
    // SERIALIZABLE the conflict raises a serialization failure instead.
    const presentation = target.presentation ?? {};
    await tx.media.createMany({
      data: [
        {
          mediaObjectId,
          title: presentation.title ?? null,
          caption: presentation.caption ?? null,
          altText: presentation.altText ?? null,
          thumbnailUrl: presentation.thumbnailUrl ?? null,
        },
      ],
      skipDuplicates: true, // presentation is set on first attach; editing is a separate concern
    });
    const mediaRow = await tx.media.findUniqueOrThrow({ where: { mediaObjectId }, select: { id: true } });

    try {
      const attachment = await handler.create(tx, mediaRow.id, target.subjectId, target.context ?? {});
      return {
        mediaId: mediaRow.id,
        attachmentId: attachment.id,
        subjectType: target.subjectType,
        subjectId: target.subjectId,
      };
    } catch (error) {
      if (isPrismaForeignKeyConstraintError(error)) {
        throw new NotFoundException(
          t('errors.media_link.subject_not_found', { subjectType: target.subjectType, subjectId: target.subjectId }),
        );
      }

      throw error;
    }
  }

  async detach(
    mediaObjectId: string,
    target: { subjectId: string; subjectType: ModelResourceType },
  ): Promise<{ removed: number }> {
    const media = await this.db.mediaObject.findUnique({
      where: {
        id: mediaObjectId,
        // eslint-disable-next-line no-restricted-syntax -- single-row pre-read for a write by id, not a collection read
        AND: this.ability.getCurrentResourceConditions(ResourceType.MediaObject, Action.update),
      },
      select: { mimeType: true, media: { select: { id: true } } },
    });
    if (!media) {
      throw new NotFoundException(t('errors.media_object.not_found', { id: mediaObjectId }));
    }

    if (!media.media) {
      return { removed: 0 }; // never attached
    }

    const kind = mediaKindForMime(media.mimeType);
    const handler = kind ? LINK_HANDLERS[linkKey(target.subjectType, kind)] : undefined;
    if (!handler) {
      throw new BadRequestException(t('errors.media_link.cannot_detach_type', { subjectType: target.subjectType }));
    }

    await this.assertSubjectReadable(target.subjectType, target.subjectId);
    return { removed: await handler.remove(this.db, media.media.id, target.subjectId) };
  }

  /**
   * The caller must be able to *read* the target subject. Read is the bar for
   * attaching media: whoever the read rules let see a game or an event may
   * contribute media to it (a spectator at a competitive event can post
   * photos). For a `Public` game or event, that is every signed-in user. The
   * endpoint paths apply it, and so does every contribution when it is made,
   * whether or not it will wait for review. Not applied in attachWithin: a
   * reviewer's approval carries its own authority.
   */
  async assertSubjectReadable(
    subjectType: ResourceType,
    subjectId: string,
    client: Prisma.TransactionClient = this.db,
  ): Promise<void> {
    // eslint-disable-next-line no-restricted-syntax, @typescript-eslint/consistent-type-assertions -- single-row existence check on the link subject, not a collection read; a subject type that isn't a model is refused below, a narrowing of the enum TypeScript can't make here (#1321)
    const AND = this.ability.getCurrentResourceConditions(subjectType as ModelResourceType, Action.read);

    let found: { id: string } | null;
    if (subjectType === ResourceType.Game) {
      found = await client.game.findUnique({ where: { id: subjectId, AND }, select: { id: true } });
    } else if (subjectType === ResourceType.Event) {
      found = await client.event.findUnique({ where: { id: subjectId, AND }, select: { id: true } });
    } else {
      throw new BadRequestException(t('errors.media_link.cannot_link_subject', { subjectType }));
    }

    if (!found) {
      throw new ForbiddenException(t('errors.media_link.forbidden_attach', { subjectType, subjectId }));
    }
  }
}
