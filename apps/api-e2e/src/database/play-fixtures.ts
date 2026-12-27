import type { PrismaClient } from '@bge/database';
import { randomUUID } from 'node:crypto';
import { tabletopPlatform } from '../support/seeded-platforms';

/**
 * What a play needs around it, arranged directly in the database: plays have no
 * routes yet (#478), so the two specs that hold their shape (#2007) are
 * DB-only. Every row carries a name of its own, so tests never collide.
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

/** One date of a fresh event. */
export async function arrangeOccurrence(prisma: PrismaClient): Promise<string> {
  const { id } = await prisma.eventOccurrence.create({
    data: { event: { create: { title: 'Game night', createdById: await arrangeUser(prisma) } } },
    select: { id: true },
  });

  return id;
}

/** A calendar day, as Prisma takes a `date` column: UTC midnight of it. */
export const day = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);
