import { UnrecoverableError } from 'bullmq';

/**
 * A fetch or import job whose Job row is gone. Its import batch was deleted,
 * such as when queueing the batch failed part way, so nobody asks for the
 * game any more and there is no row to fail. A fetch job fails rather than
 * completes, because its parent import job needs a game and this one fetches
 * none (#122).
 */
export class ImportJobGoneError extends UnrecoverableError {
  constructor(jobId: string) {
    super(`Import jobId=${jobId} is gone; its batch was deleted, so this attempt does nothing`);
  }
}
