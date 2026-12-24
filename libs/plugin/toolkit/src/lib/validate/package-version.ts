import { parseNpmJson } from '@boardgamesempire/plugin-analysis';
import { isCanonicalVersion } from '@boardgamesempire/plugin-manifest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { message } from '../messages.js';
import type { ReportItem } from '../report.js';

const PACKAGE_JSON_FILE = 'package.json';

/** The one field of package.json compared here (#1855). */
const packageVersionSchema = z.object({ version: z.string() });

const readPackageVersion = async (rootDir: string): Promise<string | undefined> => {
  try {
    const text = await readFile(join(rootDir, PACKAGE_JSON_FILE), 'utf8');
    const parsed = packageVersionSchema.safeParse(parseNpmJson(text));

    return parsed.success ? parsed.data.version : undefined;
  } catch {
    // npm refuses to pack a folder whose package.json it can't read, and in a
    // plugin artifact such a file leaves no version to compare.
    return undefined;
  }
};

/**
 * A PACKAGE_VERSION_MISMATCH error when `rootDir`'s package.json gives a
 * version other than the plugin manifest's (#1855). The server reads only the
 * plugin manifest's, so a difference means one of the two files is out of date.
 * A manifest version that isn't canonical is left to the manifest validator,
 * which reports it already.
 */
export const packageVersionErrors = async (rootDir: string, manifestVersion: unknown): Promise<ReportItem[]> => {
  if (typeof manifestVersion !== 'string' || !isCanonicalVersion(manifestVersion)) {
    return [];
  }

  const packageVersion = await readPackageVersion(rootDir);

  if (packageVersion === undefined || packageVersion === manifestVersion) {
    return [];
  }

  return [
    {
      at: PACKAGE_JSON_FILE,
      code: 'PACKAGE_VERSION_MISMATCH',
      message: message('PACKAGE_VERSION_MISMATCH', { manifestVersion, packageVersion }),
    },
  ];
};
