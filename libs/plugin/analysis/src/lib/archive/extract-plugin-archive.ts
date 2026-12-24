import {
  createPluginArchiveChecker,
  PLUGIN_ARCHIVE_MAX_ENTRIES,
  PLUGIN_ARCHIVE_MAX_EXTRACTED_BYTES,
  PLUGIN_ARCHIVE_MAX_PATH_BYTES,
  PLUGIN_ARCHIVE_MAX_SEGMENT_BYTES,
} from '@boardgamesempire/plugin-manifest';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { extract as createTarExtract } from 'tar-stream';
import { PluginArchiveRefusedError } from './archive.errors.js';
import { isGzipMagic } from './gzip-magic.js';

export interface PluginArchiveExtraction {
  readonly entryCount: number;
  readonly extractedBytes: number;
}

const TAR_BLOCK_BYTES = 512;

/**
 * The tar framing one entry may carry under the archive rules (#1094, #1166):
 * its header block, a pax header block and the pax records, and up to a block
 * less one of padding after its body. The pax records are sized for the
 * longest name the rules allow (a top-level folder name, a slash, the path
 * inside it, and a `./` and a trailing slash some tools add) plus a block for
 * the other records a tool may write (times, owner, size).
 */
const PER_ENTRY_FRAMING_BYTES =
  TAR_BLOCK_BYTES +
  TAR_BLOCK_BYTES +
  Math.ceil(
    (PLUGIN_ARCHIVE_MAX_SEGMENT_BYTES + 1 + PLUGIN_ARCHIVE_MAX_PATH_BYTES + 3 + TAR_BLOCK_BYTES) / TAR_BLOCK_BYTES,
  ) *
    TAR_BLOCK_BYTES +
  (TAR_BLOCK_BYTES - 1);

/**
 * How many decompressed bytes the extractor will walk (#1094). Zero blocks and
 * pax headers are not entries, so neither the entry cap nor the extracted-size
 * cap sees them, and a small gzip could otherwise make the server walk
 * gigabytes. The bound is the extracted cap, plus the framing each entry the
 * rules allow may carry, plus 1 MiB for the archive's end blocks and global
 * headers. The framing is sized from the name caps, so an artifact whose pax
 * records hold only its name and the usual times, owner and size (as
 * `bge-plugin build` writes it) is never refused here. The archive rules do
 * not bound any other pax record, so an archive carrying more can pass them
 * and still be refused here as `extracted-size` (#1166). The server and
 * `bge-plugin validate` both extract through this function, so they refuse
 * the same archives.
 */
export const PLUGIN_ARCHIVE_MAX_DECOMPRESSED_BYTES =
  PLUGIN_ARCHIVE_MAX_EXTRACTED_BYTES + PLUGIN_ARCHIVE_MAX_ENTRIES * PER_ENTRY_FRAMING_BYTES + 1024 * 1024;

export interface PluginArchiveExtractOptions {
  /** Lets a test use a small bound instead of generating gigabytes. */
  readonly maxDecompressedBytes?: number;
}

/** The hook can only tighten the bound: a non-finite or non-positive value is ignored. */
export const boundedDecompressedLimit = (requested: number | undefined): number =>
  requested !== undefined && Number.isFinite(requested) && requested > 0
    ? Math.min(requested, PLUGIN_ARCHIVE_MAX_DECOMPRESSED_BYTES)
    : PLUGIN_ARCHIVE_MAX_DECOMPRESSED_BYTES;

/** A write that hit something already there: the archive's fault, not the disk's. */
const COLLISION_CODES: ReadonlySet<string> = new Set(['EEXIST', 'ENOTDIR', 'EISDIR']);

/** A name the filesystem cannot hold is the archive's fault too. */
const NAME_TOO_LONG = 'ENAMETOOLONG';

const errorCode = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined;

/**
 * A filesystem error carries the failed `syscall`. It is the server's fault
 * unless its code shows the archive caused it (a collision, a name too long).
 * A damaged archive is not told apart by the error's shape, but by which stream
 * failed first (#1167).
 */
const isFilesystemError = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && 'syscall' in err && typeof err.syscall === 'string';

interface ErrorEmitter {
  once(event: 'error', listener: (error: unknown) => void): unknown;
}

const readHead = async (path: string): Promise<Buffer> => {
  const file = await open(path, 'r');
  try {
    const head = Buffer.alloc(2);
    const { bytesRead } = await file.read(head, 0, 2, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
};

/**
 * Extracts a plugin artifact (#1094) into `intoDir`, stripping its top-level
 * directory. The archive is untrusted: every header goes through the archive
 * checker before its body is read, and every file is written here, by name,
 * with `wx` so nothing is overwritten or followed through a link. Nothing an
 * archive says can write outside `intoDir`.
 *
 * The extractor owns its output. On any failure it removes everything it wrote,
 * `intoDir` included, before it rethrows, so a caller never sees half an
 * extraction. So `intoDir` must not exist yet, and its parent must: an
 * existing `intoDir` fails with `EEXIST` and is left as it is.
 */
export const extractPluginArchive = async (
  archivePath: string,
  intoDir: string,
  options: PluginArchiveExtractOptions = {},
): Promise<PluginArchiveExtraction> => {
  if (!isGzipMagic(await readHead(archivePath))) {
    throw new PluginArchiveRefusedError('not-gzip');
  }

  // Made before the cleanup below can run, so the cleanup only ever removes a
  // directory this call created (#1094).
  await mkdir(intoDir, { mode: 0o755 });

  try {
    return await extractInto(archivePath, intoDir, boundedDecompressedLimit(options.maxDecompressedBytes));
  } catch (err) {
    // A failed cleanup must not replace the error that caused it.
    await rm(intoDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
};

const countDecompressed = (limit: number): Transform => {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      callback(seen > limit ? new PluginArchiveRefusedError('extracted-size') : null, chunk);
    },
  });
};

const extractInto = async (
  archivePath: string,
  intoDir: string,
  maxDecompressedBytes: number,
): Promise<PluginArchiveExtraction> => {
  const checker = createPluginArchiveChecker();
  const tar = createTarExtract();
  let entryCount = 0;
  let extractedBytes = 0;

  // Only the gunzip and tar streams fail because the archive is damaged, so of
  // the errors the streams raise, only theirs are reported as `corrupt`. A
  // refusal keeps its own rule, and any other error propagates as it is
  // (#1167). One failure destroys the other streams with the same error, so the
  // stream that failed first is its source.
  let first: { readonly error: unknown; readonly ofArchive: boolean } | undefined;

  // Call before the stream is given to `pipeline`, so this listener runs ahead
  // of the one that destroys the other streams.
  const watch = <S extends ErrorEmitter>(stream: S, ofArchive: boolean): S => {
    stream.once('error', (error) => {
      first ??= { error, ofArchive };
    });

    return stream;
  };

  watch(tar, true);

  // Runs alongside the loop below. A failure surfaces there (the extract
  // stream is destroyed with it); the rejection here is only awaited at the
  // end, so it must not also escape as unhandled.
  const reading = pipeline(
    watch(createReadStream(archivePath), false),
    watch(createGunzip(), true),
    watch(countDecompressed(maxDecompressedBytes), false),
    tar,
  );
  reading.catch(() => undefined);

  try {
    for await (const entry of tar) {
      const { header } = entry;
      const verdict = checker.check({ name: header.name, type: header.type, size: header.size });

      if (!verdict.ok) {
        throw new PluginArchiveRefusedError(verdict.rule, verdict.entry);
      }

      entryCount += 1;
      extractedBytes += header.size;

      // The top-level directory's counterpart is `intoDir` itself.
      if (verdict.path === '') {
        entry.resume();
        continue;
      }

      const target = join(intoDir, verdict.path);

      try {
        if (verdict.kind === 'directory') {
          await mkdir(target, { recursive: true, mode: 0o755 });
          entry.resume();
          continue;
        }

        await mkdir(dirname(target), { recursive: true, mode: 0o755 });

        // An upstream failure (a zlib error, the decompression bound) destroys
        // `tar`, and with it the entry still being filled, while we awaited
        // mkdir. `pipeline` never settles on a source that is already
        // destroyed, so stop here and surface the upstream failure instead.
        // Only the entry is checked: `tar` is also destroyed after a normal
        // finish (an archive with no end blocks), when the entry holds its
        // whole body and pipes fine.
        if (entry.destroyed) {
          await reading;
          throw new PluginArchiveRefusedError('corrupt', header.name);
        }

        await pipeline(entry, watch(createWriteStream(target, { flags: 'wx', mode: 0o644 }), false));
      } catch (err) {
        // A duplicate name, or a file and a directory at one path.
        if (isFilesystemError(err)) {
          const code = errorCode(err) ?? '';
          if (COLLISION_CODES.has(code)) {
            throw new PluginArchiveRefusedError('corrupt', header.name);
          }

          if (code === NAME_TOO_LONG) {
            throw new PluginArchiveRefusedError('unsafe-path', header.name);
          }
        }

        throw err;
      }
    }

    await reading;

    const finished = checker.finish();
    if (!finished.ok) {
      throw new PluginArchiveRefusedError(finished.rule, finished.entry);
    }

    return { entryCount, extractedBytes };
  } catch (err) {
    // Tear the streams down and let them settle before the caller removes
    // the directory they were writing into.
    tar.destroy();
    await reading.catch(() => undefined);

    // A zlib or tar error: the archive is damaged.
    if (first?.ofArchive === true && first.error === err) {
      throw new PluginArchiveRefusedError('corrupt');
    }

    throw err;
  }
};
