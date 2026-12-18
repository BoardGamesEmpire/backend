import { FileStore } from '@tus/file-store';
import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import { Transform } from 'node:stream';

/** What the store asks of the upload route's server (#62). */
export interface TusFileStoreHooks {
  /**
   * Called as tus starts writing a part of upload `id`, from inside the
   * request; answers what to run when the part's first bytes arrive.
   */
  receiving(id: string): () => Promise<void>;

  /** Drops the upload: refuses, before anything is removed, one a finalize has claimed. */
  remove(id: string): Promise<void>;
}

/**
 * tus's `FileStore` as the upload route needs it (#62):
 *
 * - it doesn't offer `creation-defer-length`: the route refuses an upload that
 *   doesn't say how large it is, as it checks the size before a byte arrives;
 * - a part's first bytes, not its request, renew the upload's idle window, so a
 *   PATCH that is refused or sends nothing renews nothing;
 * - termination drops the row first, and only while no finalize has claimed
 *   it, so a cancel can't race the last part into media it says it cancelled.
 */
export class TusFileStore extends FileStore {
  constructor(
    options: ConstructorParameters<typeof FileStore>[0],
    private readonly hooks: TusFileStoreHooks,
  ) {
    super(options);
    this.extensions = this.extensions.filter((extension) => extension !== 'creation-defer-length');
  }

  override write(readable: IncomingMessage | Readable, id: string, offset: number): Promise<number> {
    return super.write(onFirstBytes(readable, this.hooks.receiving(id)), id, offset);
  }

  override remove(id: string): Promise<void> {
    return this.hooks.remove(id);
  }
}

/** `readable`, passed through, running `first` (which must not reject) before its first bytes go on. */
function onFirstBytes(readable: Readable, first: () => Promise<void>): Readable {
  let seen = false;
  const watched = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (seen || chunk.length === 0) {
        callback(null, chunk);
        return;
      }

      seen = true;
      void first().then(() => callback(null, chunk));
    },
  });
  readable.on('error', (error) => watched.destroy(error));

  return readable.pipe(watched);
}
