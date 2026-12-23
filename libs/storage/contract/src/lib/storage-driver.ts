import type { Buffer } from 'node:buffer';
import type { Readable } from 'node:stream';
import type {
  GetOptions,
  ListOptions,
  ListResult,
  ObjectMeta,
  RetrievedObject,
  SignedUrl,
  SignedUrlOptions,
  StorageOp,
  StoredObject,
} from './types.js';

/**
 * Byte-mover behind a stable interface. Implementations own only byte transport
 * and storage-level metadata; ownership, reach, and CASL live on `MediaObject`.
 *
 * Implementations MUST:
 *  - compute an authoritative sha256 `checksum` and `size` during `put`
 *  - leave nothing at the key when `put` throws: a caller treats a failed put
 *    as having stored nothing, and doesn't delete after it, as storage that
 *    refused the write may refuse the delete too (#62)
 *  - throw `PutCleanupError`, with the failure as its cause, from a `put` that
 *    could not remove what it had written, so the caller keeps a record of the
 *    key to delete later (#62)
 *  - throw `ObjectNotFoundError` from `get`/`head` for unknown keys
 *  - treat `delete` as idempotent (no error if the key is already absent)
 */
export interface StorageDriver {
  delete(key: string): Promise<void>;
  get(key: string, options?: GetOptions): Promise<RetrievedObject>;
  head(key: string): Promise<StoredObject>;
  list(prefix: string, options?: ListOptions): Promise<ListResult>;

  /**
   * Cheap liveness probe for readiness checks. Resolves if the backend is
   * reachable; throws a `StorageError` (typically `StorageUnavailableError`)
   * otherwise. MUST be read-only — no object is created, mutated, or deleted.
   */
  ping(): Promise<void>;

  put(key: string, body: Readable | Buffer, meta: ObjectMeta): Promise<StoredObject>;
  signedUrl(key: string, op: StorageOp, options: SignedUrlOptions): Promise<SignedUrl>;

  /**
   * Stable identifier (e.g. 'localdisk'). Stamped onto `StoredObject.driverSlug`.
   */
  readonly slug: string;
}
