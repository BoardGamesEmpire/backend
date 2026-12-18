import { CodedHttpException } from '@bge/i18n';
import { Http } from '@status/codes';
import { parseUploadMetadata } from './upload-metadata';

const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');

function refusal(header: string): unknown {
  try {
    parseUploadMetadata(header);
  } catch (error) {
    return error;
  }

  throw new Error('expected a refusal');
}

describe('parseUploadMetadata (#62)', () => {
  it('decodes each key and its base64 value', () => {
    expect(parseUploadMetadata(`filename ${b64('cat 🐈.png')},filetype ${b64('image/png')}`)).toEqual({
      filename: 'cat 🐈.png',
      filetype: 'image/png',
    });
  });

  it('reads no header, or an empty one, as no metadata', () => {
    expect(parseUploadMetadata(undefined)).toEqual({});
    expect(parseUploadMetadata('')).toEqual({});
  });

  it('reads a key with no value as an empty value, as the tus protocol allows', () => {
    expect(parseUploadMetadata(`is_confidential,filetype ${b64('image/png')}`)).toEqual({
      is_confidential: '',
      filetype: 'image/png',
    });
  });

  it.each([
    ['a value that is not base64', 'filename not*base64!'],
    ['a value of the wrong length for base64', 'filename abc'],
    ['a key named twice', `filename ${b64('a')},filename ${b64('b')}`],
    ['an empty pair', `filename ${b64('a')},,filetype ${b64('b')}`],
    ['more than a key and a value', `filename ${b64('a')} ${b64('b')}`],
    // tus reads the header again when it creates the upload, and refuses
    // these; the route refuses them first, with the same code (#62).
    ['a pair with spaces around it', ` filename ${b64('a.png')} , filetype ${b64('image/png')}`],
    ['a key that is not ASCII', `fïlename ${b64('a.png')}`],
  ])('refuses %s with a coded 400 (#62)', (_case, header) => {
    const error = refusal(header);
    const coded = error instanceof CodedHttpException ? error : undefined;

    expect(coded?.getStatus()).toBe(Http.BadRequest);
    expect(coded?.getResponse()).toMatchObject({ code: 'UPLOAD_METADATA_INVALID' });
  });
});
