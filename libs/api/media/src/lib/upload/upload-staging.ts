import { describeThrown } from '@bge/logger';
import type { MediaConfig } from '@bge/storage';
import { STAGING_FOLDER } from '@bge/storage';
import type { OnModuleInit } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isCuid } from '@paralleldrive/cuid2';
import { constants } from 'node:fs';
import { access, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export { STAGING_FOLDER };

// jest runs specs in a VM realm whose `Error` differs from the one fs throws,
// so the errno is read by duck typing rather than `instanceof`.
const isENOENT = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';

/**
 * The folder where uploads in progress are staged, one file per upload named
 * by its id, at `<media root>/.uploads` (#62, #1251). It is derived from
 * `MEDIA_LOCAL_DISK_ROOT`, so it lives on the media volume and needs no
 * setting of its own. The local disk storage driver refuses any key inside it.
 */
@Injectable()
export class UploadStaging implements OnModuleInit {
  readonly dir: string;

  constructor(config: ConfigService) {
    this.dir = resolve(config.getOrThrow<MediaConfig>('media').localDiskRoot, STAGING_FOLDER);
  }

  /**
   * Creates the folder and checks the server can write to it, so a media root
   * it can't write fails the boot with the folder's name instead of the first
   * upload with a 500 (#62).
   */
  async onModuleInit(): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true });
      await access(this.dir, constants.W_OK);
    } catch (error) {
      throw new Error(
        `The upload staging folder ${this.dir} could not be created or is not writable: ${describeThrown(error)}. ` +
          'It sits inside MEDIA_LOCAL_DISK_ROOT; give the server write access to that folder.',
        { cause: error },
      );
    }
  }

  /**
   * The staged file of the upload `id`. Only an id shaped like one this server
   * issues is accepted, so no other name, and no path, ever reaches the
   * filesystem from here.
   */
  pathFor(id: string): string {
    if (!isCuid(id)) {
      throw new Error(`Refused a staged upload path for '${id}', which is not an upload id`);
    }

    return join(this.dir, id);
  }

  /** Removes the staged file of the upload `id`. A file that is already gone is no failure. */
  async remove(id: string): Promise<void> {
    await rm(this.pathFor(id), { force: true });
  }

  /**
   * The ids of the staged files last written before `olderThan`, for the sweep
   * (#62). An entry not named like an upload id is never listed: a later
   * protocol may keep other files here, and only an upload's own file may be
   * removed by id.
   */
  async listStagedIds(olderThan: Date): Promise<string[]> {
    let names: string[];
    try {
      names = (await readdir(this.dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && isCuid(entry.name))
        .map((entry) => entry.name);
    } catch (error) {
      if (isENOENT(error)) {
        return [];
      }

      throw error;
    }

    const ids: string[] = [];
    for (const name of names) {
      const info = await stat(join(this.dir, name)).catch((error: unknown) => {
        if (isENOENT(error)) {
          return null; // finished or removed since the folder was read
        }

        throw error;
      });

      if (info !== null && info.mtime < olderThan) {
        ids.push(name);
      }
    }

    return ids;
  }
}
