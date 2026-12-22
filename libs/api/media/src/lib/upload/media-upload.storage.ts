import type { MediaUpload } from '@bge/database';
import { MediaUploadProtocol } from '@bge/database';
import { describeThrown } from '@bge/logger';
import { HttpException, Logger } from '@nestjs/common';
import type { StorageEngine } from 'multer';
import { once } from 'node:events';
import type { WriteStream } from 'node:fs';
import { createWriteStream } from 'node:fs';
import type { Readable, TransformCallback } from 'node:stream';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { OpenUploadParams } from './media-upload.service';
import { uploadTooLarge } from './media-upload.service';
import type { StagedMultipartFile } from './staged-file';

const storageFailures = new WeakSet<object>();

/**
 * Marks an error as the server's own failure, not the client's, and returns it
 * (#1251): the database refusing to open the upload, or the media volume
 * refusing its bytes. Only an object can be marked.
 */
const markUploadStorageFailure = <E>(error: E): E => {
  if (typeof error === 'object' && error !== null) {
    storageFailures.add(error);
  }

  return error;
};

/**
 * Whether an error multer reports is the server's own failure (#1251). The
 * mark decides, as neither an error's class nor its code says whose failure it
 * is: a body that breaks off and a full disk both fail with a plain `Error`.
 */
export const isUploadStorageFailure = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && storageFailures.has(error);

/** What the engine needs from the upload service, bound to the request that runs it. */
export interface MediaUploadStorageDeps {
  discard(id: string): Promise<void>;
  open(params: OpenUploadParams): Promise<MediaUpload>;
  pathFor(id: string): string;
}

/**
 * Multer storage engine for a media upload (#1251). For the file part it
 * opens an upload, which refuses it before a byte is read when its type,
 * size, the uploader's open uploads or their quota rule it out, then streams
 * the part to the upload's staged file, never to memory, counting the bytes
 * against `maxBytes` as they go.
 *
 * Nothing is left behind on a failure: a file over the limit, a full disk or a
 * client that goes away mid-body all drop the upload, row and file, before the
 * callback runs. Multer stores nothing for a file whose callback failed, so
 * the engine has to. A file stored before the rest of the form is refused is
 * dropped through `_removeFile`.
 *
 * Its own failures are marked, so `isUploadStorageFailure` can tell them from
 * a body that breaks off, whose error reaches the callback too.
 */
export class MediaUploadStorage implements StorageEngine {
  private readonly logger = new Logger(MediaUploadStorage.name);

  /**
   * @param declaredBytes What the request says it carries (its
   *   `Content-Length`), so the size the upload declares. The form's other
   *   parts make it a little more than the file.
   * @param maxBytes The most bytes the file may be.
   */
  constructor(
    private readonly deps: MediaUploadStorageDeps,
    private readonly declaredBytes: bigint,
    private readonly maxBytes: bigint,
  ) {}

  private readonly inFlight = new Set<Promise<unknown>>();

  _handleFile(
    _req: unknown,
    file: Express.Multer.File,
    callback: (error?: unknown, info?: Partial<Express.Multer.File> & StagedMultipartFile) => void,
  ): void {
    const stored = this.track(this.store(file));
    stored.then(
      (staged) => callback(null, staged),
      (error: unknown) => callback(error),
    );
  }

  /**
   * Settles once every file this engine is storing or removing has been
   * stored or dropped. Multer answers a body that breaks off without waiting
   * for the engine, so the interceptor waits here before the refusal goes out.
   * Work that starts while it waits is waited on too: multer can drop a file
   * stored after the body broke off, through `_removeFile`, once the first
   * wait has begun.
   */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  /**
   * Drops an upload whose file was stored when multer refuses the rest of the
   * form. A failure is logged here, because multer reports the form's own
   * error; the sweep removes what is left.
   */
  _removeFile(_req: unknown, file: Express.Multer.File, callback: (error: Error | null) => void): void {
    const uploadId = 'uploadId' in file && typeof file.uploadId === 'string' ? file.uploadId : undefined;
    if (uploadId === undefined) {
      callback(null);
      return;
    }

    this.track(this.deps.discard(uploadId)).then(
      () => callback(null),
      (error: Error) => {
        this.logger.warn(`Upload ${uploadId} could not be dropped; the sweep removes it: ${describeThrown(error)}`);
        callback(error);
      },
    );
  }

  /** Holds `work` in the set `idle` waits on until it settles. */
  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work)).catch(() => undefined);

    return work;
  }

  private async store(file: Express.Multer.File): Promise<StagedMultipartFile> {
    const upload = await this.deps
      .open({
        protocol: MediaUploadProtocol.Multipart,
        declaredBytes: this.declaredBytes < this.maxBytes ? this.declaredBytes : this.maxBytes,
        mimeType: file.mimetype,
        originalName: file.originalname ?? null,
      })
      .catch((error: unknown) => {
        // A refusal is the client's answer; anything else is the server failing.
        throw error instanceof HttpException ? error : markUploadStorageFailure(error);
      });

    const path = this.deps.pathFor(upload.id);
    const gate = new ByteGate(this.maxBytes);
    const sink = openSink(path, file.stream);

    try {
      await pipeline(file.stream, gate, sink);
    } catch (error) {
      // A source that failed at once can beat the sink's own open, which would
      // then create the file after it was removed. Wait for the sink to close.
      if (!sink.closed) {
        await once(sink, 'close');
      }

      await this.deps
        .discard(upload.id)
        .catch((cleanupError: unknown) =>
          this.logger.warn(
            `Upload ${upload.id} could not be dropped; the sweep removes it: ${describeThrown(cleanupError)}`,
          ),
        );
      throw error;
    }

    return { uploadId: upload.id, path, size: gate.size };
  }
}

/**
 * The write stream for `source`'s bytes, which marks its own error as the
 * server's failure. `pipeline` also destroys it when the source or the gate
 * fails, with their error, and destroys the source first: a source destroyed
 * before it ended means the error is not the write stream's. The listener has
 * to go on before `pipeline`'s own, which destroys the source when the write
 * stream fails.
 */
const openSink = (path: string, source: Readable): WriteStream => {
  const sink = createWriteStream(path, { flags: 'wx' });
  sink.on('error', (error) => {
    if (!source.destroyed || source.readableEnded) {
      markUploadStorageFailure(error);
    }
  });

  return sink;
};

/** Passes bytes through while it counts them, and refuses the file past `limitBytes`. */
class ByteGate extends Transform {
  size = 0;

  constructor(private readonly limitBytes: bigint) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.size += chunk.length;
    if (BigInt(this.size) > this.limitBytes) {
      callback(uploadTooLarge(this.limitBytes));
      return;
    }

    callback(null, chunk);
  }
}
