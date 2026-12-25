import type { PluginArtifact } from '@bge/database';
import type { AdvisoryCheckRecord, PluginDirectoryResolverService, PluginGrantAuthorityService } from '@bge/plugin';
import { PluginDirectoryNotFoundError } from '@bge/plugin';
import type { PluginArtifactDirectory, PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import type { Logger } from '@nestjs/common';
import type { AdvisoryConfirmation } from '../advisory/advisory-confirmation';
import { confirmAdvisoryCheck } from '../advisory/advisory-confirmation';
import { PluginArtifactNotFoundError } from '../artifacts.errors';
import { parseRequestedSha256 } from '../receive/requested-sha256';
import type { PluginArtifactStore } from '../store/plugin-artifact.store';
import { readStoredAdvisoryCheck } from '../store/plugin-artifact.store';
import { removeArtifactRowBestEffort } from '../store/remove-artifact-row';

/** What one caller of the step does with a received plugin artifact: install it, or stage it as an update. */
export interface ReceivedArtifactPlan<TResult> {
  readonly actorId: string;

  /** What the server admin confirmed about the artifact's advisory check (#1095). */
  readonly advisoryConfirmation: AdvisoryConfirmation;

  /** The answer when the work is already done, looked for before the row is touched. */
  alreadyDone(sha256: PluginArtifactSha256): Promise<TResult | null>;

  /** Refuses an artifact that is not for this caller; its row stays. */
  assertFits?(artifact: PluginArtifact): void;

  /** The warning to log when the look for a winner after a refusal fails; without it, nothing is logged. */
  describeFailedLook?(err: unknown): string;

  handOff(
    artifact: PluginArtifact,
    directory: PluginArtifactDirectory,
    advisoryCheck: AdvisoryCheckRecord,
  ): Promise<TResult>;

  notServerAdmin(): Error;
  readonly requestedSha256: string;

  /** For the log line when the row cannot be deleted afterwards. */
  situation(result: TResult): string;

  /** The answer when a concurrent call finished first. */
  winner(sha256: PluginArtifactSha256): Promise<TResult | null>;
}

/**
 * The steps that installing a received plugin artifact and staging it as an
 * update share (#1367): authority, the checksum, work already done, the row,
 * its directory, the advisory confirmations (#1095), the hand-off to the plugin
 * runtime, and the row's deletion.
 * A refusal keeps the row, so the server admin can try again. A refusal of the
 * confirmations or of the hand-off looks for a winner first.
 */
export class ReceivedArtifactStep {
  constructor(
    private readonly store: PluginArtifactStore,
    private readonly directories: PluginDirectoryResolverService,
    private readonly authority: PluginGrantAuthorityService,
    private readonly logger: Logger,
  ) {}

  async run<TResult>(plan: ReceivedArtifactPlan<TResult>): Promise<TResult> {
    // Before anything is read: refreshing the artifact's row moves its expiry,
    // which only a server admin may do. The runtime checks again.
    if (!(await this.authority.isServerAdmin(plan.actorId))) {
      throw plan.notServerAdmin();
    }

    const sha256 = parseRequestedSha256(plan.requestedSha256);
    if (sha256 === null) {
      throw new PluginArtifactNotFoundError(plan.requestedSha256);
    }

    // The first run deleted the artifact's row, so a repeat would answer not
    // found: look at what it left behind first.
    const done = await plan.alreadyDone(sha256);
    if (done !== null) {
      return done;
    }

    // The refresh moves the expiry forward as it reads the row, so a sweep
    // running meanwhile keeps the artifact's directory. An expired row reads as
    // absent.
    const artifact = await this.store.refreshForInstall(sha256, new Date());
    if (artifact === null) {
      // A concurrent call for the same checksum may have committed and deleted
      // the row since the look above: the work is done all the same.
      const winner = await plan.winner(sha256);
      if (winner !== null) {
        return winner;
      }

      throw new PluginArtifactNotFoundError(sha256);
    }

    plan.assertFits?.(artifact);
    const directory = await this.directoryOf(artifact, sha256);

    let result: TResult;
    try {
      // Against the row as just read, so a check run again since the server
      // admin read the artifact decides. Ahead of the runtime, whose own
      // confirmations come after these. Inside the `try`: a concurrent call may
      // have committed already, and then there is nothing left to confirm
      // (#1095).
      const advisoryCheck = confirmAdvisoryCheck(
        artifact.slug,
        readStoredAdvisoryCheck(artifact),
        plan.advisoryConfirmation,
      );

      result = await plan.handOff(artifact, directory, advisoryCheck);
    } catch (err) {
      const winner = await this.winnerAfterRefusal(plan, sha256);
      if (winner === null) {
        throw err;
      }

      return winner;
    }

    // The work is done whatever happens here.
    await this.removeRow(sha256, plan.situation(result));

    return result;
  }

  private async directoryOf(artifact: PluginArtifact, sha256: PluginArtifactSha256): Promise<PluginArtifactDirectory> {
    try {
      return await this.directories.resolve(artifact.slug, sha256);
    } catch (err) {
      if (err instanceof PluginDirectoryNotFoundError) {
        // A row without its directory can never be used: drop it, but only as
        // read here. A re-post since then has placed the directory again and
        // written the row anew (#1180).
        await this.removeRow(sha256, "The plugin artifact's directory is gone", artifact.expiresAt);
        throw new PluginArtifactNotFoundError(sha256);
      }

      throw err;
    }
  }

  /**
   * A concurrent call for the same checksum, as from a double click, may have
   * committed first, so this one was refused: the work is done all the same.
   * While no winner is found, the refusal is the answer, whatever it was. A
   * look that fails counts as none found, so the refusal stays the answer.
   */
  private async winnerAfterRefusal<TResult>(
    plan: ReceivedArtifactPlan<TResult>,
    sha256: PluginArtifactSha256,
  ): Promise<TResult | null> {
    try {
      return await plan.winner(sha256);
    } catch (err) {
      if (plan.describeFailedLook !== undefined) {
        this.logger.warn(plan.describeFailedLook(err));
      }

      return null;
    }
  }

  private removeRow(sha256: PluginArtifactSha256, situation: string, readExpiresAt?: Date): Promise<void> {
    return removeArtifactRowBestEffort(this.store, this.logger, sha256, situation, readExpiresAt);
  }
}
