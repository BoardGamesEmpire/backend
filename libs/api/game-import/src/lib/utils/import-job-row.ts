import type { ContentFormat, DatabaseService, Prisma } from '@bge/database';
import { JobStatus } from '@bge/database';
import { IMPORT_TRANSACTION_OPTIONS } from '../constants/import-transaction.constants';
import type { PersistedJobResult, PersistedProductJobResult } from '../interfaces/import-job.interface';
import { ImportJobGoneError } from './import-job-gone.error';
import { lockGame } from './match-lock';

/**
 * Moves an import job's row to Running, or leaves a finished one as it is, and
 * records the job's own BullMQ id. `startedAt` is owned by the fetch processor,
 * set on the first Pending → Running transition, so it isn't pushed later here.
 *
 * Guarded against terminal states: a row cancelled by its base's failure sweep
 * must not be resurrected by a flow that was already in flight.
 *
 * Throws when the row is gone, rather than finished: its batch was deleted
 * after Redis took the job. Importing would add a game or a product that nobody
 * is told of (#122).
 */
export async function markImportRunning(
  db: Pick<DatabaseService, 'job'>,
  jobId: string,
  bullmqJobId: string,
): Promise<void> {
  const { count } = await db.job.updateMany({
    where: { id: jobId, status: { in: [JobStatus.Pending, JobStatus.Running] } },
    data: { status: JobStatus.Running, bullmqJobId },
  });

  if (count === 0 && (await db.job.findUnique({ where: { id: jobId }, select: { id: true } })) === null) {
    throw new ImportJobGoneError(jobId);
  }
}

/** What marking an import job Completed came to. */
export interface ImportCompletion {
  /** The game or product is new to the game catalog, or back in it, and no import had announced it. */
  addedToCatalog: boolean;

  /** False when the job's row was already terminal, so nothing was written. */
  completed: boolean;
}

/**
 * Marks an import job Completed, unless its row is already terminal, and says
 * whether what it imported is new to the game catalog, or back in it, with
 * nobody told yet. The DataGateway link holds that, not this run: a run that
 * stored the game or product and then failed told nobody, and a later one finds
 * it already there. One import claims it, and only by completing (#1576, #2069).
 *
 * `source` names the DataGateway link the import stored, which is a product's
 * claim. A game can have a link for each of several DataGateways, and is
 * announced once, so its claim covers all of them (#927).
 */
export function completeImportJob(
  db: DatabaseService,
  jobId: string,
  result: PersistedJobResult | PersistedProductJobResult,
  source: { externalId: string; gatewayId: string },
): Promise<ImportCompletion> {
  return db.$transaction(async (tx) => {
    const { count } = await tx.job.updateMany({
      where: { id: jobId, status: { in: [JobStatus.Pending, JobStatus.Running] } },
      data: {
        status: JobStatus.Completed,
        completedAt: new Date(),
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma's InputJsonValue needs an index signature, which an interface lacks, so the types aren't comparable and the cast goes through unknown (#1321)
        result: result as unknown as Prisma.InputJsonValue,
        ...('productId' in result ? { productId: result.productId } : { gameId: result.gameId }),
      },
    });
    if (count === 0) {
      return { addedToCatalog: false, completed: false };
    }

    const data = { announcedAt: new Date() };
    let announced: Prisma.BatchPayload;
    if ('productId' in result) {
      announced = await tx.productSource.updateMany({ where: { ...source, announcedAt: null }, data });
    } else {
      // So that an import linking the game meanwhile sees this claim, or has
      // stored its link in time for it.
      await lockGame(tx, result.gameId);
      announced = await tx.gameSource.updateMany({ where: { gameId: result.gameId, announcedAt: null }, data });
    }

    return { addedToCatalog: announced.count > 0, completed: true };
  }, IMPORT_TRANSACTION_OPTIONS);
}

/**
 * The content format the DataGateway's free text arrives in, as its last
 * interview stored it. Null when it declared none, or when its row is gone,
 * and the text is then read as plain text.
 */
export async function contentFormatOf(
  db: Pick<DatabaseService, 'dataGateway'>,
  gatewayId: string,
): Promise<ContentFormat | null> {
  const gateway = await db.dataGateway.findUnique({ where: { id: gatewayId }, select: { contentFormat: true } });

  return gateway?.contentFormat ?? null;
}
