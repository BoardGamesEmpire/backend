import {
  isCanonicalVersion,
  PLUGIN_ARCHIVE_MAX_SEGMENT_BYTES,
  PLUGIN_SLUG_PATTERN,
} from '@boardgamesempire/plugin-manifest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

/** npm's own top-level folder name, the name used when the plugin manifest gives no usable slug and version. */
export const FALLBACK_ARTIFACT_NAME = 'package';

/** The longest file name the build writes for a plugin artifact named `<name>`: its checksum file. */
const CHECKSUM_FILE_SUFFIX = '.tgz.sha256';

/**
 * Whether `name` gives file names past the 255 bytes a file name may have on
 * most filesystems, the limit the archive rules set for one path segment
 * (#1093). A slug of up to 104 characters and a version of up to 256 can pass
 * it, and the write would then fail with no code to report.
 */
export const isArtifactNameTooLong = (name: string): boolean =>
  Buffer.byteLength(`${name}${CHECKSUM_FILE_SUFFIX}`, 'utf8') > PLUGIN_ARCHIVE_MAX_SEGMENT_BYTES;

/**
 * The two plugin manifest fields the name comes from, read before the
 * validator runs. The validator judges the rest, and reports these two
 * fields itself when they are wrong (#1093, #1322).
 */
const nameFieldsSchema = z.object({
  slug: z.string().regex(PLUGIN_SLUG_PATTERN),
  version: z.string(),
});

/**
 * `<slug>-<version>`: the plugin artifact's top-level folder and, with
 * `.tgz`, its file name (#1093). Only a slug the server accepts and a version
 * written in canonical form name it (#318). Anything else, `v1.2.0` and a
 * plugin manifest that is not JSON included, gives `package`, so a bad slug or
 * version is reported once, by the validator, never as an archive rule the
 * plugin author didn't break.
 */
export const artifactNameFor = (manifestText: string): string => {
  let json: unknown;

  try {
    json = JSON.parse(manifestText);
  } catch {
    return FALLBACK_ARTIFACT_NAME;
  }

  const parsed = nameFieldsSchema.safeParse(json);

  return parsed.success && isCanonicalVersion(parsed.data.version)
    ? `${parsed.data.slug}-${parsed.data.version}`
    : FALLBACK_ARTIFACT_NAME;
};

/**
 * The name `artifactNameFor` gives the `manifest.json` in `rootDir`, or
 * `package` when there is none to read: the plugin manifest's own check
 * reports that (#1093).
 */
export const readArtifactName = async (rootDir: string): Promise<string> => {
  let manifestText: string;

  try {
    manifestText = await readFile(join(rootDir, 'manifest.json'), 'utf8');
  } catch {
    return FALLBACK_ARTIFACT_NAME;
  }

  return artifactNameFor(manifestText);
};
