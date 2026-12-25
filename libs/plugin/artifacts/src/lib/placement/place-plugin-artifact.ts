import type { DatabaseService } from '@bge/database';
import { lockPluginArtifact, PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS } from '@bge/plugin';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { PLUGIN_SLUG_PATTERN } from '@boardgamesempire/plugin-manifest';
import { lstat, mkdir, rename, utimes } from 'node:fs/promises';
import { join } from 'node:path';

const errorCode = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined;

/**
 * Makes the slug directory if it is missing, and refuses one that is a
 * symbolic link. Every rename into it comes straight after this check.
 */
const ensureSlugDirectory = async (slugDir: string): Promise<void> => {
  await mkdir(slugDir, { recursive: true });

  if ((await lstat(slugDir)).isSymbolicLink()) {
    throw new Error(`${slugDir} is a symbolic link; a plugin directory must be a directory inside the plugins root`);
  }
};

/**
 * Renames the extracted directory to its checksum path. The artifact sweep
 * leaves slug directories alone, but something else, such as a manual
 * `rmdir`, may still remove the slug directory between the `mkdir` and the
 * rename (#1094). A rename that finds no slug directory makes and checks it
 * again (#1180) and tries once more; a second failure propagates, as any
 * other failure does.
 */
const renameIntoSlugDirectory = async (extractDir: string, slugDir: string, target: string): Promise<void> => {
  await ensureSlugDirectory(slugDir);

  try {
    await rename(extractDir, target);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') {
      throw err;
    }

    await ensureSlugDirectory(slugDir);
    await rename(extractDir, target);
  }
};

/**
 * Moves an extracted plugin artifact to `<root>/<slug>/<sha256>/` (#1094). The
 * rename is atomic, so of two identical posts at once one wins, and the other
 * finds the directory already present. That post's own copy stays in
 * `extractDir` for the caller to delete, once no lock is held (#1180).
 *
 * An existing directory is touched: the sweep removes an unreferenced
 * directory once its mtime is over an hour old, and a re-post whose database
 * row just expired would otherwise be swept between this call and the new row.
 * The server places through {@link placePluginArtifactUnderLock}, so the sweep
 * can't act between finding the directory and touching it.
 *
 * A slug directory that is a symbolic link is refused, and the extracted
 * directory is left for the caller to clean up. The loader refuses an
 * artifact behind a linked slug directory, and the sweep never follows a
 * link, so one placed through it could never load and never be swept.
 *
 * The check catches a link that is already there. It assumes that only the
 * server writes to the plugins root: the check and the rename are separate
 * steps, so a link swapped in between them is not caught.
 */
export const placePluginArtifact = async (
  extractDir: string,
  pluginsRoot: string,
  slug: string,
  sha256: PluginArtifactSha256,
): Promise<'placed' | 'already-present'> => {
  // A slug is a plain string and becomes a path. `readArtifactIdentity` checks it
  // first, so a failure here is a caller's bug, not an archive's.
  if (!PLUGIN_SLUG_PATTERN.test(slug)) {
    throw new Error(`${JSON.stringify(slug)} is not a plugin slug, so it cannot name a directory`);
  }

  const slugDir = join(pluginsRoot, slug);
  const target = join(slugDir, sha256);

  try {
    await renameIntoSlugDirectory(extractDir, slugDir, target);
    return 'placed';
  } catch (err) {
    const code = errorCode(err);
    if (code !== 'EEXIST' && code !== 'ENOTEMPTY') {
      throw err;
    }
  }

  const now = new Date();
  await utimes(target, now, now);

  return 'already-present';
};

/**
 * {@link placePluginArtifact} under the lock on the checksum (#1180). The
 * artifact sweep moves a directory away under the same lock, after looking at
 * it again. So a re-post touches the directory before the sweep looks, and
 * the sweep keeps it, or waits for the sweep and then places its own copy.
 *
 * On storage so slow that the transaction runs out, the commit fails and the
 * post with it, so no artifact row names a directory the sweep may have moved.
 */
export const placePluginArtifactUnderLock = (
  db: Pick<DatabaseService, '$transaction'>,
  extractDir: string,
  pluginsRoot: string,
  slug: string,
  sha256: PluginArtifactSha256,
): Promise<'placed' | 'already-present'> =>
  db.$transaction(
    async (tx) => {
      await lockPluginArtifact(tx, sha256);

      return placePluginArtifact(extractDir, pluginsRoot, slug, sha256);
    },
    { timeout: PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS },
  );
