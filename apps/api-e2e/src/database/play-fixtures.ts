import type { PlayEditing, PlayFlagStatus, PlayNoteSharing, PrismaClient, Reach, User } from '@bge/database';
import { EventParticipationStatus, PlayRole, SystemRole } from '@bge/database';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { tabletopPlatform } from '../support/seeded-platforms';

/**
 * What a play needs around it, arranged directly in the database: plays have no
 * routes yet (#478), so the specs that hold their shape (#2007) and who they
 * are open to (#2008) are DB-only. Every row carries a name of its own, so
 * tests never collide.
 */

/** A fresh game on the seeded Tabletop platform. */
export async function arrangePlatformGame(prisma: PrismaClient, title = 'e2e game'): Promise<string> {
  const { id: platformId } = await tabletopPlatform(prisma);
  const { id } = await prisma.platformGame.create({
    data: { game: { create: { title } }, platform: { connect: { id: platformId } } },
    select: { id: true },
  });

  return id;
}

export async function arrangeUser(prisma: PrismaClient): Promise<string> {
  const username = `player-${randomUUID()}`;
  const { id } = await prisma.user.create({
    data: { username, email: `${username}@example.test` },
    select: { id: true },
  });

  return id;
}

/**
 * Someone holding `User`, as every signed-in user does, in the shape the shared
 * friendship helpers take. Given `roles`, they hold those instead: an elevated
 * user keeps `User` beside the role, and an anonymous user never has it.
 */
export async function arrangeSignedInUser(
  prisma: PrismaClient,
  roles: readonly SystemRole[] = [SystemRole.User],
): Promise<{ user: User }> {
  const user = await prisma.user.update({
    where: { id: await arrangeUser(prisma) },
    data: { roles: { create: roles.map((name) => ({ role: { connect: { name } } })) } },
  });

  return { user };
}

/** A fresh event with one date. Whoever created it doesn't attend. */
export async function arrangeEvent(prisma: PrismaClient): Promise<{ eventId: string; occurrenceId: string }> {
  const { id: occurrenceId, eventId } = await prisma.eventOccurrence.create({
    data: { event: { create: { title: 'Game night', createdById: await arrangeUser(prisma) } } },
    select: { id: true, eventId: true },
  });

  return { eventId, occurrenceId };
}

/** One date of a fresh event. */
export async function arrangeOccurrence(prisma: PrismaClient): Promise<string> {
  return (await arrangeEvent(prisma)).occurrenceId;
}

/** `userId`'s place at the event, under one of the shipped event roles. */
export async function attend(prisma: PrismaClient, eventId: string, userId: string, role: SystemRole): Promise<string> {
  const { id } = await prisma.eventAttendee.create({
    data: {
      eventId,
      userId,
      status: EventParticipationStatus.Attending,
      role: { create: { role: { connect: { name: role } } } },
    },
    select: { id: true },
  });

  return id;
}

/** A fresh household and its roster, each under one of the shipped household roles. */
export async function arrangeHousehold(
  prisma: PrismaClient,
  roster: readonly { role: SystemRole; userId: string }[],
): Promise<string> {
  const { id } = await prisma.household.create({
    data: {
      name: `household-${randomUUID()}`,
      createdById: await arrangeUser(prisma),
      members: {
        create: roster.map(({ role, userId }) => ({
          user: { connect: { id: userId } },
          role: { create: { role: { connect: { name: role } } } },
        })),
      },
    },
    select: { id: true },
  });

  return id;
}

export interface PlayArranged {
  readonly audienceLimited?: boolean;
  readonly editing?: PlayEditing;

  /** Chosen editors, by user id. */
  readonly editors?: readonly string[];

  readonly householdId?: string;

  /** Who is on it. Each plays on a side of their own unless given another role. */
  readonly people?: readonly { accepted?: boolean; role?: PlayRole; userId: string }[];

  readonly reach?: Reach;
  readonly recordedById?: string;

  /** The event date of each sitting in turn, null for one at no event. The last is the current one. */
  readonly sittings?: readonly (string | null)[];
}

/** A play as a create path will store it, with one sitting at no event unless given others. */
export async function arrangePlay(prisma: PrismaClient, given: PlayArranged): Promise<string> {
  const { editors = [], people = [], sittings = [null], ...columns } = given;
  const platformGameId = await arrangePlatformGame(prisma);

  return prisma.$transaction(async (tx) => {
    const { id: playId } = await tx.play.create({
      data: { platformGameId, ...columns, editors: { create: editors.map((userId) => ({ userId })) } },
      select: { id: true },
    });

    for (const { role = PlayRole.Player, ...person } of people) {
      const side = role === PlayRole.Player ? await tx.playSide.create({ data: { playId } }) : null;
      await tx.playPlayer.create({ data: { playId, role, sideId: side?.id, ...person } });
    }

    for (const occurrenceId of sittings) {
      const { id } = await tx.playSitting.create({ data: { playId, occurrenceId, date: day('2026-12-19') } });
      await tx.play.update({ where: { id: playId }, data: { currentSittingId: id } });
    }

    return playId;
  });
}

export interface NoteArranged {
  readonly authorId: string;

  /** The game it is found under: its play's, unless given another. */
  readonly platformGameId?: string;

  readonly playId: string;
  readonly sharing?: PlayNoteSharing;
  readonly sideId?: string;
  readonly text?: string;
}

/** A play note as a create path will store it, private unless given a sharing (#2011). */
export async function arrangeNote(prisma: PrismaClient, given: NoteArranged): Promise<string> {
  const { platformGameId } = await prisma.play.findUniqueOrThrow({
    where: { id: given.playId },
    select: { platformGameId: true },
  });
  const { id } = await prisma.playNote.create({
    data: { platformGameId, text: 'Try the other door next time.', ...given },
    select: { id: true },
  });

  return id;
}

export interface FlagArranged {
  readonly authorId: string;
  readonly dismissalReason?: string;
  readonly playId: string;
  readonly settledAt?: Date;
  readonly settledById?: string;
  readonly status?: PlayFlagStatus;
  readonly text?: string;
}

/** A play flag as a create path will store it, open unless given a status (#2012). */
export async function arrangeFlag(prisma: PrismaClient, given: FlagArranged): Promise<string> {
  const { id } = await prisma.playFlag.create({
    data: { text: 'The blue side had 42, not 24.', ...given },
    select: { id: true },
  });

  return id;
}

/** A calendar day, as Prisma takes a `date` column: UTC midnight of it. */
export const day = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);

/** What refused `write`, in full, for its constraint's name. Fails when nothing did. */
export async function refusalOf(write: Promise<unknown>): Promise<string> {
  try {
    await write;
  } catch (error) {
    return inspect(error, { depth: null, showHidden: true });
  }

  throw new Error('Expected the database to refuse this write, and it took it.');
}
