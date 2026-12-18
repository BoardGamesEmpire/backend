/** MIME types accepted on upload. SVG and HTML are deliberately excluded — both
 *  are script vectors. Promote to config when per-instance tuning is needed. */
export const ALLOWED_UPLOAD_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'application/pdf',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
]);

/** Types safe to render inline (non-scripting). Anything allowed but not in this
 *  set is served as an attachment — defense-in-depth if the allowlist grows. */
export const INLINE_SAFE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'application/pdf',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
]);

/** Ceiling for a single multipart upload, whatever the `maxUploadMebibytes`
 *  setting allows: a file sent in one request is held to this, and a larger
 *  one goes in several requests (#62, #1251). */
export const MAX_MULTIPART_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB
