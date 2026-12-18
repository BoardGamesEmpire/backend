/** The tus route, under the api's global prefix (#62). */
export const TUS_UPLOAD_ROUTE = 'media-uploads';

/** The tus route's whole path, which tus puts in `Location`. `main.ts` sets the `api` prefix. */
export const TUS_UPLOAD_PATH = `/api/${TUS_UPLOAD_ROUTE}`;

/** The type of a body of upload bytes, the only one tus reads (#62). */
export const TUS_UPLOAD_CONTENT_TYPE = 'application/offset+octet-stream';

/** The header that tells a tus client when its upload expires unless more of it arrives (#62). */
export const UPLOAD_EXPIRES = 'Upload-Expires';

/**
 * The request headers a tus client sends (#62), which a browser's CORS
 * preflight for an upload from another origin asks to send.
 */
export const TUS_REQUEST_HEADERS: readonly string[] = [
  'Tus-Resumable',
  'Upload-Concat',
  'Upload-Defer-Length',
  'Upload-Length',
  'Upload-Metadata',
  'Upload-Offset',
];

/** Whether `path` is the tus route or an upload under it (#62). */
export function isTusUploadPath(path: string): boolean {
  return path === TUS_UPLOAD_PATH || path.startsWith(`${TUS_UPLOAD_PATH}/`);
}
