/** An upload's file in the staging folder once every byte has arrived (#62). */
export interface StagedFile {
  readonly path: string;

  /** The bytes that arrived, which may not be more than the upload declared. */
  readonly size: bigint;
}

/**
 * What the multipart storage engine leaves on `req.file` (#1251), as far as a
 * handler reads it: the upload it opened and the file it staged. Kept narrow,
 * as multer's own `File` type carries fields only some storage engines set.
 */
export interface StagedMultipartFile {
  readonly path: string;
  readonly size: number;
  readonly uploadId: string;
}
