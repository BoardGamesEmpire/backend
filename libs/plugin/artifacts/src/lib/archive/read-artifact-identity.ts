import { PluginArchiveRefusedError } from '@boardgamesempire/plugin-analysis';
import { PLUGIN_MANIFEST_FILENAME } from '@boardgamesempire/plugin-contract';
import { PLUGIN_ARCHIVE_MAX_MANIFEST_BYTES, PLUGIN_SLUG_PATTERN } from '@boardgamesempire/plugin-manifest';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** Failures that mean the archive put no readable file at `manifest.json`. */
const NO_MANIFEST_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

/** What an extracted plugin artifact's manifest says it is, read before placement. */
export interface ArtifactIdentity {
  /** The plugin slug, which names the directory the artifact is placed in. */
  readonly slug: string;

  /**
   * The manifest's `version` as written, or null when it is not a string. The
   * manifest schema does not rewrite it, so this is the version the assessment
   * reports. A missing one is the assessment's to refuse, with its own copy.
   */
  readonly version: string | null;
}

/**
 * The slug and version an extracted plugin artifact declares. Refuses a
 * manifest that is missing, not JSON, or whose slug is not a valid plugin slug
 * (`manifest-slug`), so a slug can never be a path: its one dot stands between
 * two names (#1102). The version is read here too, so a receipt from a registry
 * entry can refuse another version before anything is placed (#1097).
 *
 * The runtime lib reads a manifest whole and sets no cap, so this one does: a
 * manifest over the archive rules' manifest cap is never read into memory
 * (`manifest-size`). The archive checker refuses such a manifest while it is
 * extracted, so this is the second line behind it (#1094).
 *
 * Any other read failure (EACCES, EIO, EMFILE) is the server's, not the
 * archive's, and propagates as it is, as the extractor's do.
 */
export const readArtifactIdentity = async (extractDir: string): Promise<ArtifactIdentity> => {
  const path = join(extractDir, PLUGIN_MANIFEST_FILENAME);
  const refuse = () => new PluginArchiveRefusedError('manifest-slug', PLUGIN_MANIFEST_FILENAME);

  let parsed: unknown;
  try {
    if ((await stat(path)).size > PLUGIN_ARCHIVE_MAX_MANIFEST_BYTES) {
      throw new PluginArchiveRefusedError('manifest-size', PLUGIN_MANIFEST_FILENAME);
    }

    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err instanceof PluginArchiveRefusedError) {
      throw err;
    }

    const code =
      typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
    if (err instanceof SyntaxError || (code !== undefined && NO_MANIFEST_CODES.has(code))) {
      throw refuse();
    }

    throw err;
  }

  const slug = typeof parsed === 'object' && parsed !== null && 'slug' in parsed ? parsed.slug : undefined;
  if (typeof slug !== 'string' || !PLUGIN_SLUG_PATTERN.test(slug)) {
    throw refuse();
  }

  const version =
    typeof parsed === 'object' && parsed !== null && 'version' in parsed && typeof parsed.version === 'string'
      ? parsed.version
      : null;

  return { slug, version };
};
