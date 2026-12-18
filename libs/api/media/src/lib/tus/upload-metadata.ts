import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';
import { Metadata } from '@tus/utils';

const invalidMetadata = (cause: unknown): CodedHttpException =>
  new CodedHttpException(Http.BadRequest, 'UPLOAD_METADATA_INVALID', t('errors.upload.metadata_invalid'), {
    cause,
  });

/**
 * A tus `Upload-Metadata` header (#62), read by tus's own parser, the one tus
 * runs again when it creates the upload, so the route refuses exactly what tus
 * would: comma-separated pairs of an ASCII key and its base64 value, decoded.
 * A key may come without a value, which reads as an empty one. No header, or
 * a blank one, is no metadata.
 */
export function parseUploadMetadata(header: string | undefined): Record<string, string> {
  if (header === undefined || header.trim() === '') {
    return {};
  }

  let parsed: Record<string, string | null>;
  try {
    parsed = Metadata.parse(header);
  } catch (error) {
    throw invalidMetadata(error);
  }

  return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, value ?? '']));
}
