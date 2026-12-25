import type { PluginArtifact } from '@bge/database';
import { DatabaseService, Prisma } from '@bge/database';
import type { AdvisoryFailure, AdvisoryFinding, AdvisoryOutcome } from '@boardgamesempire/plugin-analysis';
import { advisoryFindingSchema } from '@boardgamesempire/plugin-analysis';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { Injectable } from '@nestjs/common';
import type { AdvisoryCheckResult } from '../advisory/npm-advisory.client';

/** A received plugin artifact expires 7 days after it was posted or last refreshed (#1094). */
export const PLUGIN_ARTIFACT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface RecordReceivedArtifactInput {
  readonly advisoryCheck: AdvisoryCheckResult;

  /** When the check in `advisoryCheck` began: a result written since then is newer than it. */
  readonly advisoryStartedAt: Date;

  readonly compressedBytes: number;
  readonly receivedById: string;
  readonly registrySlug: string | null;
  readonly sha256: PluginArtifactSha256;
  readonly slug: string;
  readonly url: string | null;
  readonly version: string;
}

/** The advisory check a row holds (#1095). `findings` is null unless npm was asked and answered. */
export interface StoredAdvisoryCheck {
  readonly checkedAt: Date;
  readonly failure: AdvisoryFailure | null;
  readonly findings: readonly AdvisoryFinding[] | null;
  readonly outcome: AdvisoryOutcome;
  readonly upstreamStatus: number | null;
}

export const readStoredAdvisoryCheck = (row: PluginArtifact): StoredAdvisoryCheck => {
  const findings = row.advisoryFindings === null ? null : advisoryFindingSchema.array().safeParse(row.advisoryFindings);
  if (findings !== null && !findings.success) {
    throw new Error(`The advisory findings stored for plugin artifact ${row.sha256} cannot be read`, {
      cause: findings.error,
    });
  }

  return {
    checkedAt: row.advisoryCheckedAt,
    failure: row.advisoryFailure,
    findings: findings?.data ?? null,
    outcome: row.advisoryOutcome,
    upstreamStatus: row.advisoryUpstreamStatus,
  };
};

/**
 * A result as the columns that hold it, so a write of one never leaves part of
 * the last: findings are cleared unless this result has them (#1095). Only a
 * failure leaves `advisoryCompletedAt` as it was, since it says when a check
 * last completed, whatever failed afterwards.
 */
const advisoryColumns = (result: AdvisoryCheckResult, now: Date) => ({
  advisoryOutcome: result.outcome,
  advisoryCheckedAt: now,
  advisoryFailure: result.outcome === 'Failed' ? result.failure : null,
  advisoryUpstreamStatus: result.outcome === 'Failed' ? result.upstreamStatus : null,
  advisoryFindings: result.outcome === 'Checked' ? [...result.findings] : Prisma.DbNull,
  ...(result.outcome === 'Failed' ? {} : { advisoryCompletedAt: now }),
});

/** The `PluginArtifact` rows: one per distinct received archive, keyed by checksum (#1094). */
@Injectable()
export class PluginArtifactStore {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Records a receipt. Posting the same archive again keeps one row and
   * moves it to the latest receipt: expiry, link and sender. The slug,
   * version and size cannot differ for the same checksum.
   *
   * The registry moves only to another registry. A registry vouched for these
   * bytes, and the installer and the stager copy it onto the plugin for the
   * update check, so a later post of them by link or upload, which names no
   * registry, keeps it (#1097).
   *
   * The advisory result is written with a new row, and then goes through
   * `recordAdvisoryCheck` whether or not the row was there already: an upsert
   * doesn't say which, and the times can't tell, since another post may have
   * written a result in the same millisecond. So a slow check never replaces a
   * newer result (#1095).
   */
  async recordReceived(input: RecordReceivedArtifactInput, now: Date): Promise<PluginArtifact> {
    const expiresAt = this.expiryFrom(now);
    const { sha256, slug, version, compressedBytes, url, registrySlug, receivedById } = input;
    const { advisoryCheck, advisoryStartedAt } = input;

    const row = await this.db.pluginArtifact.upsert({
      where: { sha256 },
      create: {
        sha256,
        slug,
        version,
        compressedBytes,
        url,
        registrySlug,
        receivedById,
        receivedAt: now,
        expiresAt,
        ...advisoryColumns(advisoryCheck, now),
      },
      update: { expiresAt, url, receivedById, receivedAt: now, ...(registrySlug === null ? {} : { registrySlug }) },
    });

    // Gone by now, as when an install took it: the row as it was received.
    return (await this.recordAdvisoryCheck(sha256, advisoryCheck, advisoryStartedAt, now)) ?? row;
  }

  /**
   * Writes the result of a check that began at `startedAt` on the live row,
   * unless a result was written since: a check that times out after another
   * one answered must not replace the answer (#1095). A result that is not a
   * failure also replaces a failed one, whenever that was written: a check
   * that hung and timed out tells nothing against one that got an answer. It is
   * held to the last check that completed instead, even when a failure has
   * replaced that one's result, so a failure never lets an older answer in. The
   * row's expiry does not move. Answers the live row as it now stands, or null
   * when there is none, so nothing is ever created for an artifact that is
   * gone.
   */
  async recordAdvisoryCheck(
    sha256: PluginArtifactSha256,
    result: AdvisoryCheckResult,
    startedAt: Date,
    now: Date,
  ): Promise<PluginArtifact | null> {
    await this.db.pluginArtifact.updateMany({
      where: {
        sha256,
        expiresAt: { gt: now },
        ...(result.outcome === 'Failed'
          ? { advisoryCheckedAt: { lte: startedAt } }
          : { OR: [{ advisoryCompletedAt: null }, { advisoryCompletedAt: { lte: startedAt } }] }),
      },
      data: advisoryColumns(result, now),
    });

    return this.findLive(sha256, now);
  }

  /** The row, unless it has expired. */
  findLive(sha256: PluginArtifactSha256, now: Date): Promise<PluginArtifact | null> {
    return this.db.pluginArtifact.findFirst({ where: { sha256, expiresAt: { gt: now } } });
  }

  /**
   * Reads the row for an install, or for an update staging (#1096), and moves
   * its expiry forward. The guard on `expiresAt` makes an expired row (which
   * the sweep may be deleting) read as absent, so neither starts from a row
   * about to vanish.
   */
  async refreshForInstall(sha256: PluginArtifactSha256, now: Date): Promise<PluginArtifact | null> {
    const { count } = await this.db.pluginArtifact.updateMany({
      where: { sha256, expiresAt: { gt: now } },
      data: { expiresAt: this.expiryFrom(now) },
    });

    return count === 0 ? null : this.db.pluginArtifact.findUnique({ where: { sha256 } });
  }

  /**
   * A missing row is fine. With `readExpiresAt`, only the row as it was read is
   * deleted (#1180): a re-post, or another install's refresh, has moved the
   * expiry since, and its row stays.
   */
  async remove(sha256: PluginArtifactSha256, readExpiresAt?: Date): Promise<void> {
    await this.db.pluginArtifact.deleteMany({
      where: { sha256, ...(readExpiresAt === undefined ? {} : { expiresAt: readExpiresAt }) },
    });
  }

  /**
   * Deletes every row whose expiry has come, and says how many: the artifact
   * sweep's first step (#1094). From then on nothing names the directory of
   * an artifact nobody installed, and the sweep removes it once it is older
   * than its grace period. `lte` here and `gt` in `findLive` and
   * `refreshForInstall` agree on the instant a row expires, so a refresh the
   * deletion races either finds the row live and keeps it, or finds it gone.
   */
  async removeExpired(now: Date): Promise<number> {
    const { count } = await this.db.pluginArtifact.deleteMany({ where: { expiresAt: { lte: now } } });
    return count;
  }

  private expiryFrom(now: Date): Date {
    return new Date(now.getTime() + PLUGIN_ARTIFACT_TTL_MS);
  }
}
