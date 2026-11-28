/**
 * A multipart body multer or busboy refused on a media upload (#1605): a file
 * over the limit, a file in another field, a body cut off, a malformed part
 * header, no boundary, `multipart/mixed`. `MulterExceptionFilter` answers it
 * with catalog copy and a stable code. The parser's own error, whose English
 * message never reaches the client, is kept as the cause, for the log.
 */
export class MediaUploadRefusedError extends Error {
  override readonly name = 'MediaUploadRefusedError';

  constructor(options: ErrorOptions) {
    super('The media upload is not a multipart form this route takes', options);
  }
}
