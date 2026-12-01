import type { PrismaClient } from '@bge/database';
import { ContentType, EventParticipationStatus, GameMedium, PlatformType, Reach, SystemRole } from '@bge/database';
import { randomUUID } from 'node:crypto';
import { arrangeCollectionEntry } from '../game-collection/game-collection-fixtures';
import { tabletopPlatform } from '../support/seeded-platforms';

const HOUR_MS = 60 * 60 * 1000;

/** An ISO timestamp `hours` from now, or before now when negative, as a date's start or end is sent. */
export const hoursFromNow = (hours: number): string => new Date(Date.now() + hours * HOUR_MS).toISOString();

/**
 * Makes `userId` an attendee of the event by writing the row an accepted
 * invite writes: a participant, Attending and dated, never left at the
 * schema's Invited (#742). For a spec that needs many attendees, one no route
 * seats, or a time of joining of its own; `inviteAndAccept` is the way in
 * otherwise.
 */
export async function arrangeAttendee(
  prisma: PrismaClient,
  { eventId, joinedAt = new Date(), userId }: { eventId: string; joinedAt?: Date; userId: string },
): Promise<{ attendeeId: string }> {
  const { id } = await prisma.eventAttendee.create({
    data: {
      createdAt: joinedAt,
      status: EventParticipationStatus.Attending,
      rsvpDate: joinedAt,
      event: { connect: { id: eventId } },
      user: { connect: { id: userId } },
      role: { create: { role: { connect: { name: SystemRole.EventParticipant } } } },
    },
    select: { id: true },
  });

  return { attendeeId: id };
}

/**
 * An offered entry for `ownerId`'s attendee row on `eventId`: a fresh game in
 * the owner's collection, put on their list for the event. The owner must
 * already attend the event. List entries grant nothing, so arranging them
 * after the actors' first requests is safe.
 *
 * The collection entry is the game-collection suites' own fixture, kept at the
 * schema's default reach, so a change to how a collection entry is
 * arranged lands in one place.
 *
 * The result is exactly a direct-add body's two required fields, so a spec can
 * send it as is.
 *
 * Extracted when a second suite needed it (#558), on the concrete-first rule
 * `../support/wire.ts` describes.
 */
export async function arrangeListEntry(
  prisma: PrismaClient,
  eventId: string,
  ownerId: string,
): Promise<{ platformGameId: string; suppliedById: string }> {
  const collectionId = await arrangeCollectionEntry(prisma, ownerId, Reach.Private);
  const { platformGameId } = await prisma.gameCollection.findUniqueOrThrow({
    where: { id: collectionId },
    select: { platformGameId: true },
  });
  const attendee = await prisma.eventAttendee.findUniqueOrThrow({
    where: { eventId_userId: { eventId, userId: ownerId } },
    select: { id: true },
  });
  const entry = await prisma.eventAttendeeGameList.create({
    data: { attendeeId: attendee.id, collectionId },
    select: { id: true },
  });

  return { platformGameId, suppliedById: entry.id };
}

/** The facts of an offered game a spec arranges, each left to the schema's default when not given. */
export interface OfferedGameFacts {
  readonly contentType?: ContentType;
  readonly maxPlayers?: number | null;
  readonly maxPlayTime?: number | null;
  readonly medium?: GameMedium;
  readonly minPlayers?: number | null;
  readonly minPlayTime?: number | null;

  /** The offered copy's platform type: the seeded Tabletop platform, or a platform of that type made for the suite. */
  readonly platformType?: PlatformType;

  readonly publishYear?: number | null;
  readonly subtitle?: string | null;
  readonly title?: string;
}

/** What {@link arrangeOfferedGame} made, so a spec can name each row it touches. */
export interface ArrangedOfferedGame {
  readonly collectionId: string;
  readonly entryId: string;
  readonly gameId: string;
  readonly platformGameId: string;
}

/**
 * A platform of `platformType`: the seeded Tabletop one, or one this suite
 * makes once by slug. Only Tabletop is seeded, and the offered-games filters
 * need another platform type to tell apart (#1187).
 */
export async function platformOfType(prisma: PrismaClient, platformType: PlatformType): Promise<string> {
  if (platformType === PlatformType.Tabletop) {
    return (await tabletopPlatform(prisma)).id;
  }

  const slug = `e2e-${platformType.toLowerCase()}`;
  const platform = await prisma.platform.upsert({
    where: { slug },
    create: { name: `e2e ${platformType}`, slug, platformType },
    update: {},
    select: { id: true },
  });

  return platform.id;
}

/**
 * An offered game on `eventId`, arranged directly in the database (#1187): a
 * fresh game with `facts`, on a platform of the type named, in `ownerId`'s
 * collection, offered by `ownerId`'s attendee row. The entry owns one copy,
 * as one the api adds would, so removing it through the api removes that
 * copy and the entry with it (#1231).
 */
export async function arrangeOfferedGame(
  prisma: PrismaClient,
  options: { eventId: string; ownerId: string } & OfferedGameFacts,
): Promise<ArrangedOfferedGame> {
  const { eventId, ownerId, medium = GameMedium.Physical, platformType = PlatformType.Tabletop, ...facts } = options;
  const game = await prisma.game.create({
    data: {
      title: facts.title ?? `e2e game ${randomUUID().slice(0, 8)}`,
      subtitle: facts.subtitle ?? null,
      contentType: facts.contentType ?? ContentType.BaseGame,
      minPlayers: facts.minPlayers ?? null,
      maxPlayers: facts.maxPlayers ?? null,
      minPlayTime: facts.minPlayTime ?? null,
      maxPlayTime: facts.maxPlayTime ?? null,
      publishYear: facts.publishYear ?? null,
    },
    select: { id: true },
  });
  const platformGame = await prisma.platformGame.create({
    data: { gameId: game.id, platformId: await platformOfType(prisma, platformType) },
    select: { id: true },
  });
  const collection = await prisma.gameCollection.create({
    data: { userId: ownerId, platformGameId: platformGame.id, medium, copies: { create: {} } },
    select: { id: true },
  });
  const { id: attendeeId } = await prisma.eventAttendee.findUniqueOrThrow({
    where: { eventId_userId: { eventId, userId: ownerId } },
    select: { id: true },
  });
  const entry = await prisma.eventAttendeeGameList.create({
    data: { attendeeId, collectionId: collection.id },
    select: { id: true },
  });

  return { entryId: entry.id, collectionId: collection.id, gameId: game.id, platformGameId: platformGame.id };
}
