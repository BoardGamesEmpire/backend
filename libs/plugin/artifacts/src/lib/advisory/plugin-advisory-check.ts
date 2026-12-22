import { describeThrown } from '@bge/logger';
import { LOCKFILE_MAX_BYTES, readLockedPackages } from '@boardgamesempire/plugin-analysis';
import type { PluginArtifactDirectory } from '@boardgamesempire/plugin-contract';
import { Injectable, Logger } from '@nestjs/common';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AdvisoryCheckResult } from './npm-advisory.client';
import { NpmAdvisoryClient } from './npm-advisory.client';

const LOCKFILE = 'package-lock.json';

type LockfileText =
  | { readonly kind: 'missing' }
  | { readonly kind: 'read'; readonly text: string }
  | { readonly detail: string; readonly kind: 'unreadable' };

// Not `instanceof Error`: a test runner's realm has its own Error, which a
// file-system error isn't.
const isMissing = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';

/** Nothing but a regular file of an allowed size is opened (#1095). */
const readLockfileText = async (path: string): Promise<LockfileText> => {
  try {
    const stats = await lstat(path);
    if (!stats.isFile()) {
      return { kind: 'unreadable', detail: 'it is not a regular file' };
    }

    if (stats.size > LOCKFILE_MAX_BYTES) {
      return { kind: 'unreadable', detail: `it is larger than ${LOCKFILE_MAX_BYTES} bytes` };
    }

    return { kind: 'read', text: await readFile(path, 'utf8') };
  } catch (err) {
    return isMissing(err) ? { kind: 'missing' } : { kind: 'unreadable', detail: describeThrown(err) };
  }
};

/**
 * The advisory check of one placed plugin artifact (#1095): its
 * `package-lock.json`, the packages an install without development
 * dependencies would hold, and what npm has on them. A lockfile that is
 * missing, unreadable or has nothing to check contacts nobody.
 */
@Injectable()
export class PluginAdvisoryCheck {
  private readonly logger = new Logger(PluginAdvisoryCheck.name);

  constructor(private readonly advisories: NpmAdvisoryClient) {}

  async run(directory: PluginArtifactDirectory): Promise<AdvisoryCheckResult> {
    const lockfile = await readLockfileText(join(directory.rootDir, LOCKFILE));
    if (lockfile.kind === 'missing') {
      return { outcome: 'NoLockfile' };
    }

    if (lockfile.kind === 'unreadable') {
      return this.unreadable(directory, lockfile.detail);
    }

    const locked = readLockedPackages(lockfile.text);
    if (locked.kind === 'unreadable') {
      return this.unreadable(directory, locked.detail);
    }

    if (locked.packages.size === 0) {
      return { outcome: 'NothingToCheck' };
    }

    return this.advisories.lookUp(locked.packages);
  }

  private unreadable(directory: PluginArtifactDirectory, detail: string): AdvisoryCheckResult {
    this.logger.warn(
      `The advisory check failed (LockfileUnreadable) for plugin '${directory.slug}', artifact ${directory.sha256}: ${detail}`,
    );

    return { outcome: 'Failed', failure: 'LockfileUnreadable', upstreamStatus: null };
  }
}
