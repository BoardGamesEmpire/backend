import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALLOWED_UPLOAD_MIME_TYPES } from '../media-mime.policy';
import { matchesFileSignature, readFileHead, SIGNATURE_PROBE_BYTES } from './file-signature';

const ascii = (text: string): number[] => [...Buffer.from(text, 'latin1')];

/**
 * An EBML header as libwebm writes it, naming `docType`: EBMLVersion,
 * EBMLReadVersion, EBMLMaxIDLength, EBMLMaxSizeLength, DocType,
 * DocTypeVersion and DocTypeReadVersion, each with a one-byte size.
 */
const ebmlHeader = (docType: string): number[] => {
  const body = [
    ...[0x42, 0x86, 0x81, 0x01],
    ...[0x42, 0xf7, 0x81, 0x01],
    ...[0x42, 0xf2, 0x81, 0x04],
    ...[0x42, 0xf3, 0x81, 0x08],
    ...[0x42, 0x82, 0x80 | docType.length, ...ascii(docType)],
    ...[0x42, 0x87, 0x81, 0x04],
    ...[0x42, 0x85, 0x81, 0x02],
  ];

  return [0x1a, 0x45, 0xdf, 0xa3, 0x80 | body.length, ...body];
};

/** The first bytes of a file of each type, padded the way a real file's head is. */
const HEADS: Record<string, number[]> = {
  'image/jpeg': [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...ascii('JFIF')],
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d],
  'image/gif': [...ascii('GIF89a'), 0x01, 0x00, 0x01, 0x00],
  'image/webp': [...ascii('RIFF'), 0x24, 0x00, 0x00, 0x00, ...ascii('WEBPVP8 ')],
  'image/avif': [0x00, 0x00, 0x00, 0x1c, ...ascii('ftypavif'), 0x00, 0x00, 0x00, 0x00],
  'application/pdf': [...ascii('%PDF-1.7\n')],
  'video/mp4': [0x00, 0x00, 0x00, 0x20, ...ascii('ftypisom'), 0x00, 0x00, 0x02, 0x00],
  'video/webm': ebmlHeader('webm'),
  'audio/mpeg': [...ascii('ID3'), 0x04, 0x00, 0x00, 0x00, 0x00],
  'audio/ogg': [...ascii('OggS'), 0x00, 0x02, 0x00, 0x00],
  'audio/wav': [...ascii('RIFF'), 0x24, 0x00, 0x00, 0x00, ...ascii('WAVEfmt ')],
};

const head = (type: string): Uint8Array => Uint8Array.from(HEADS[type]);

describe('matchesFileSignature (#1258)', () => {
  it('has a signature for every allowed upload type, and none the policy does not allow', () => {
    expect(Object.keys(HEADS).sort()).toEqual([...ALLOWED_UPLOAD_MIME_TYPES].sort());
  });

  it.each(Object.keys(HEADS))('accepts the bytes of a %s file declared as %s', (type) => {
    expect(matchesFileSignature(head(type), type)).toBe(true);
  });

  it.each([...ALLOWED_UPLOAD_MIME_TYPES].filter((type) => type !== 'application/pdf'))(
    'refuses a PDF declared as %s, which is how a renamed file gets past the type check',
    (type) => {
      expect(matchesFileSignature(head('application/pdf'), type)).toBe(false);
    },
  );

  it.each([...ALLOWED_UPLOAD_MIME_TYPES])('refuses an empty file declared as %s', (type) => {
    expect(matchesFileSignature(new Uint8Array(), type)).toBe(false);
  });

  it.each([...ALLOWED_UPLOAD_MIME_TYPES])(
    'refuses a head that stops before the signature ends, declared as %s',
    (type) => {
      expect(matchesFileSignature(head(type).subarray(0, 2), type)).toBe(false);
    },
  );

  it('never matches a type the policy does not allow, however its bytes look', () => {
    expect(matchesFileSignature(head('image/png'), 'image/svg+xml')).toBe(false);
    expect(matchesFileSignature(head('application/pdf'), 'text/html')).toBe(false);
  });

  describe('where one container holds more than one type', () => {
    it('tells a WebP from a WAV by the form after RIFF', () => {
      expect(matchesFileSignature(head('image/webp'), 'audio/wav')).toBe(false);
      expect(matchesFileSignature(head('audio/wav'), 'image/webp')).toBe(false);
    });

    it('tells an AVIF from an MP4 by the brand after ftyp', () => {
      expect(matchesFileSignature(head('image/avif'), 'video/mp4')).toBe(false);
      expect(matchesFileSignature(head('video/mp4'), 'image/avif')).toBe(false);
    });

    it('accepts the avis brand as an AVIF, and not as an MP4', () => {
      const sequence = Uint8Array.from([0x00, 0x00, 0x00, 0x1c, ...ascii('ftypavis'), 0x00, 0x00, 0x00, 0x00]);

      expect(matchesFileSignature(sequence, 'image/avif')).toBe(true);
      expect(matchesFileSignature(sequence, 'video/mp4')).toBe(false);
    });

    it('accepts an AVIF whose major brand is mif1, with avif among the compatible brands, and not as an MP4', () => {
      // libheif-based encoders write this; the AVIF spec asks only for a compatible avif.
      const heifMajor = Uint8Array.from([
        0x00,
        0x00,
        0x00,
        0x1c,
        ...ascii('ftypmif1'),
        0x00,
        0x00,
        0x00,
        0x00,
        ...ascii('mif1miafavif'),
      ]);

      expect(matchesFileSignature(heifMajor, 'image/avif')).toBe(true);
      expect(matchesFileSignature(heifMajor, 'video/mp4')).toBe(false);
    });

    it('reads compatible brands only up to the end of the ftyp box', () => {
      // A 20-byte ftyp holds one compatible brand; the `avif` after it belongs to the next box.
      const mp4 = Uint8Array.from([
        0x00,
        0x00,
        0x00,
        0x14,
        ...ascii('ftypisom'),
        0x00,
        0x00,
        0x02,
        0x00,
        ...ascii('mp42avif'),
      ]);

      expect(matchesFileSignature(mp4, 'video/mp4')).toBe(true);
      expect(matchesFileSignature(mp4, 'image/avif')).toBe(false);
    });

    it('refuses a HEIC image declared as an MP4', () => {
      const heic = Uint8Array.from([
        0x00,
        0x00,
        0x00,
        0x18,
        ...ascii('ftypheic'),
        0x00,
        0x00,
        0x00,
        0x00,
        ...ascii('mif1heic'),
      ]);

      expect(matchesFileSignature(heic, 'video/mp4')).toBe(false);
    });

    it('refuses a HEIF image whose only brand is the generic mif1, declared as an MP4', () => {
      const heif = Uint8Array.from([0x00, 0x00, 0x00, 0x10, ...ascii('ftypmif1'), 0x00, 0x00, 0x00, 0x00]);

      expect(matchesFileSignature(heif, 'video/mp4')).toBe(false);
    });

    it('tells a WebM from a Matroska file by the document type in its EBML header', () => {
      expect(matchesFileSignature(Uint8Array.from(ebmlHeader('matroska')), 'video/webm')).toBe(false);
    });

    it('accepts a WebM whose header gives every field an eight-byte size, past byte 64', () => {
      const wide = (id: number[], data: number[]): number[] => [...id, 0x01, 0, 0, 0, 0, 0, 0, data.length, ...data];
      const body = [
        ...wide([0x42, 0x86], [0x01]),
        ...wide([0x42, 0xf7], [0x01]),
        ...wide([0x42, 0xf2], [0x04]),
        ...wide([0x42, 0xf3], [0x08]),
        ...wide([0x42, 0x82], ascii('webm')),
      ];
      const webm = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0, 0, 0, 0, 0, 0, body.length, ...body]);

      expect(webm.length).toBeGreaterThan(64);
      expect(matchesFileSignature(webm, 'video/webm')).toBe(true);
    });

    // Void, which any EBML element may hold as padding, can put DocType well into the file.
    const paddedEbmlHeader = (docType: string, padding: number): Uint8Array => {
      const body = [
        ...[0xec, 0x40 | (padding >> 8), padding & 0xff, ...new Array<number>(padding).fill(0)],
        ...[0x42, 0x82, 0x80 | docType.length, ...ascii(docType)],
      ];

      return Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x40 | (body.length >> 8), body.length & 0xff, ...body]);
    };

    it('reads the document type after 2 KiB of padding, and still tells a WebM from a Matroska file', () => {
      const probed = (docType: string) => paddedEbmlHeader(docType, 2048).subarray(0, SIGNATURE_PROBE_BYTES);

      expect(matchesFileSignature(probed('webm'), 'video/webm')).toBe(true);
      expect(matchesFileSignature(probed('matroska'), 'video/webm')).toBe(false);
    });

    it('refuses an EBML header that ends before it names a document type, declared as WebM', () => {
      expect(matchesFileSignature(Uint8Array.from(ebmlHeader('webm').slice(0, 20)), 'video/webm')).toBe(false);
    });

    it('accepts an MP4 whatever its other brand is', () => {
      const quicktime = Uint8Array.from([0x00, 0x00, 0x00, 0x14, ...ascii('ftypM4V '), 0x00, 0x00, 0x00, 0x00]);

      expect(matchesFileSignature(quicktime, 'video/mp4')).toBe(true);
    });
  });

  describe('audio/mpeg', () => {
    it('accepts an MPEG frame with no ID3 tag in front of it', () => {
      expect(matchesFileSignature(Uint8Array.from([0xff, 0xfb, 0x90, 0x64]), 'audio/mpeg')).toBe(true);
    });

    it.each([
      ['an MPEG-4 AAC', 0xf1],
      ['an MPEG-2 AAC', 0xf9],
    ])('refuses %s ADTS header, whose layer bits are the reserved 00', (_kind, second) => {
      expect(matchesFileSignature(Uint8Array.from([0xff, second, 0x50, 0x80]), 'audio/mpeg')).toBe(false);
    });

    it('refuses a frame header with the reserved version bits 01', () => {
      expect(matchesFileSignature(Uint8Array.from([0xff, 0xeb, 0x90, 0x64]), 'audio/mpeg')).toBe(false);
    });

    it('refuses a 0xFF byte whose next byte does not set the frame sync bits', () => {
      expect(matchesFileSignature(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), 'audio/mpeg')).toBe(false);
    });
  });
});

describe('readFileHead (#1258)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bge-file-head-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the first SIGNATURE_PROBE_BYTES bytes of a longer file', async () => {
    const path = join(dir, 'long');
    await writeFile(path, Buffer.alloc(SIGNATURE_PROBE_BYTES * 4, 7));

    const bytes = await readFileHead(path);

    expect(bytes).toHaveLength(SIGNATURE_PROBE_BYTES);
    expect(bytes.every((byte) => byte === 7)).toBe(true);
  });

  it('returns what a shorter file has, without padding', async () => {
    const path = join(dir, 'short');
    await writeFile(path, Buffer.from([1, 2, 3]));

    expect([...(await readFileHead(path))]).toEqual([1, 2, 3]);
  });

  it('returns nothing for an empty file', async () => {
    const path = join(dir, 'empty');
    await writeFile(path, Buffer.alloc(0));

    expect(await readFileHead(path)).toHaveLength(0);
  });

  it('reads the number of bytes it is asked for', async () => {
    const path = join(dir, 'ask');
    await writeFile(path, Buffer.from([9, 8, 7, 6, 5]));

    expect([...(await readFileHead(path, 2))]).toEqual([9, 8]);
  });
});
