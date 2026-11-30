import {
  allocateIncoming,
  isGzipMagic,
  PluginArchiveRefusedError,
  PluginArtifactTooLargeError,
} from '@bge/plugin-artifacts';
import { PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { StorageEngine } from 'multer';
import { createHash } from 'node:crypto';
import type { WriteStream } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { Readable, TransformCallback } from 'node:stream';
import { pipeline, Transform } from 'node:stream';
import { promisify } from 'node:util';

const pipelineAsync = promisify(pipeline);

/** What the controller reads from `req.file` once this storage has accepted an upload. */
export type PluginArtifactUploadedFile = Express.Multer.File & { readonly sha256: string };

const GZIP_MAGIC_BYTES = 2;

const storageFailures = new WeakSet<object>();

/**
 * Marks an error as the storage's own failure, and returns it unchanged
 * (#1174). Only an object can be marked; anything else comes back unmarked.
 */
export const markUploadStorageFailure = <E>(error: E): E => {
  if (typeof error === 'object' && error !== null) {
    storageFailures.add(error);
  }

  return error;
};

/**
 * Whether an error multer reports is the storage's own failure (#1174): the
 * file it refused, or the plugins volume it could not write to. Any other
 * error that is not multer's means the request could not be read. The mark
 * decides because neither an error's class nor its code says whose failure it
 * is: the request and the volume both fail with a plain `Error`, some carrying
 * a system error's code.
 */
export const isUploadStorageFailure = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && storageFailures.has(error);

const failAsStorage = (error: unknown): never => {
  throw markUploadStorageFailure(error);
};

/**
 * Multer storage engine for a posted plugin artifact (#1094). It streams the
 * upload to `<pluginsRoot>/.incoming/<id>.tgz`, never to memory, hashing it and
 * counting it as it goes, so the file never has to be read again to be
 * checksummed and a client cannot fill the disk past the cap.
 *
 * `pluginsRoot` is used exactly as configured, never realpath'd: the receiver
 * compares `path.resolve` of the archive's directory with the configured
 * root's `.incoming/`, so a resolved symlink would be refused as outside it.
 *
 * Nothing is left behind on any failure: a file over the limit, bytes that are
 * not gzip, or a client that goes away mid-body all remove the partial file
 * before the callback runs, and the callback runs once.
 *
 * Its own failures are marked, so `isUploadStorageFailure` can tell them from
 * a body that breaks off, whose error reaches the callback too (#1174).
 */
export class PluginArtifactUploadStorage implements StorageEngine {
  private readonly logger = new Logger(PluginArtifactUploadStorage.name);

  constructor(
    private readonly pluginsRoot: string,
    private readonly limitBytes: number = PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES,
  ) {}

  _handleFile(
    _req: unknown,
    file: Express.Multer.File,
    callback: (error?: unknown, info?: Partial<Express.Multer.File>) => void,
  ): void {
    this.store(file.stream).then(
      (stored) => callback(null, stored),
      (error: unknown) => callback(error),
    );
  }

  /**
   * Removes a stored file when multer refuses the rest of the form. A file it
   * cannot remove is logged here, because multer reports the form's own error:
   * it keeps this one in `storageErrors`, or drops it when the request has
   * already failed. The file stays in `.incoming` for the sweep.
   */
  _removeFile(_req: unknown, file: Express.Multer.File, callback: (error: Error | null) => void): void {
    rm(file.path, { force: true }).then(
      () => callback(null),
      (error: Error) => {
        this.logger.warn(
          `The uploaded plugin artifact at ${file.path} could not be removed and stays in .incoming: ${error.message}`,
        );
        callback(error);
      },
    );
  }

  private async store(source: Readable): Promise<Partial<Express.Multer.File> & { sha256: string }> {
    const { archivePath } = await allocateIncoming(this.pluginsRoot).catch(failAsStorage);
    const hash = createHash('sha256');
    const gate = new UploadGate(this.limitBytes, hash);

    try {
      await pipelineAsync(source, gate, openSink(archivePath, source));
    } catch (error) {
      await rm(archivePath, { force: true }).catch(failAsStorage);
      throw error;
    }

    return { path: archivePath, size: gate.size, sha256: hash.digest('hex') };
  }
}

/**
 * The write stream for `source`'s bytes, which marks its own error as the
 * storage's failure (#1174). `pipeline` also destroys it when the source or
 * the gate fails, with their error, and destroys the source first: a source
 * destroyed before it ended means the error is not the write stream's. The
 * listener has to go on before `pipeline`'s own, which destroys the source
 * when the write stream fails.
 */
const openSink = (archivePath: string, source: Readable): WriteStream => {
  const sink = createWriteStream(archivePath);
  sink.on('error', (error) => {
    if (!source.destroyed || source.readableEnded) {
      markUploadStorageFailure(error);
    }
  });

  return sink;
};

/**
 * Passes bytes through while it checks the first two for the gzip magic,
 * counts the total against the limit, and feeds the checksum.
 */
class UploadGate extends Transform {
  size = 0;
  private head = Buffer.alloc(0);
  private checked = false;

  constructor(
    private readonly limitBytes: number,
    private readonly hash: ReturnType<typeof createHash>,
  ) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.size += chunk.length;
    if (this.size > this.limitBytes) {
      callback(markUploadStorageFailure(new PluginArtifactTooLargeError(this.limitBytes)));
      return;
    }

    if (!this.checked) {
      this.head = Buffer.concat([this.head, chunk.subarray(0, GZIP_MAGIC_BYTES)]).subarray(0, GZIP_MAGIC_BYTES);
      if (this.head.length >= GZIP_MAGIC_BYTES) {
        if (!isGzipMagic(this.head)) {
          callback(markUploadStorageFailure(new PluginArchiveRefusedError('not-gzip')));
          return;
        }

        this.checked = true;
      }
    }

    this.hash.update(chunk);
    callback(null, chunk);
  }

  override _flush(callback: TransformCallback): void {
    callback(this.checked ? null : markUploadStorageFailure(new PluginArchiveRefusedError('not-gzip')));
  }
}
