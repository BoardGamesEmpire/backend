import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const invalidMetadata = (): CodedHttpException =>
  new CodedHttpException(Http.BadRequest, 'UPLOAD_METADATA_INVALID', t('errors.upload.metadata_invalid'));

/**
 * A tus `Upload-Metadata` header (#62): comma-separated pairs of a key and its
 * base64 value, decoded. A key may come without a value, which reads as an
 * empty one. Anything else (a value that isn't base64, a key named twice, an
 * empty pair) is refused, rather than read as far as it goes.
 */
export function parseUploadMetadata(header: string | undefined): Record<string, string> {
  const metadata: Record<string, string> = {};
  if (header === undefined || header.trim() === '') {
    return metadata;
  }

  for (const pair of header.split(',')) {
    const [key, value = '', ...rest] = pair.trim().split(' ');
    if (!key || rest.length > 0 || !BASE64.test(value) || Object.hasOwn(metadata, key)) {
      throw invalidMetadata();
    }

    metadata[key] = Buffer.from(value, 'base64').toString('utf8');
  }

  return metadata;
}
