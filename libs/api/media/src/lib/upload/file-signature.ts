import { open } from 'node:fs/promises';

/**
 * How many bytes from the start of a file decide its type (#1258). A WebM's
 * header names its document type after other fields and any padding (EBML's
 * Void) its writer put there; the compatible brands of an ISO base media file
 * run on as long as its `ftyp` box. Neither has a set limit, so this one is
 * ours, and a header that runs past it is refused.
 */
export const SIGNATURE_PROBE_BYTES = 4096;

type Signature = (head: Uint8Array) => boolean;

/** Whether `head` holds `bytes` starting at `offset`. A head too short to hold them does not. */
function hasBytesAt(head: Uint8Array, offset: number, bytes: readonly number[]): boolean {
  return head.length >= offset + bytes.length && bytes.every((byte, index) => head[offset + index] === byte);
}

const hasTextAt = (head: Uint8Array, offset: number, text: string): boolean =>
  hasBytesAt(head, offset, [...Buffer.from(text, 'latin1')]);

/**
 * Whether an ISO base media file names one of `brands`: its `ftyp` box holds
 * the box size at 0, `ftyp` at 4, the major brand at 8, a minor version at 12,
 * then compatible brands, four bytes each, to the end of the box. Only the
 * brands inside `head` are read.
 */
function hasBrand(head: Uint8Array, brands: readonly string[]): boolean {
  if (!hasTextAt(head, 4, 'ftyp')) {
    return false;
  }

  const boxEnd = Math.min(new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(0), head.length);
  const offsets = [8];
  for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
    offsets.push(offset);
  }

  return offsets.some((offset) => brands.some((brand) => hasTextAt(head, offset, brand)));
}

/**
 * An AVIF image or image sequence. The AVIF spec asks for `avif` (or `avis`)
 * among the compatible brands, not as the major one: an encoder built on
 * libheif may write `mif1` or `miaf` there instead (#1258).
 */
const isAvif: Signature = (head) => hasBrand(head, ['avif', 'avis']);

/**
 * The brands of a HEIF image or image sequence: HEIC, AVIF and the generic
 * `mif1`/`msf1` and `miaf` structure brands. An ISO base media file that names
 * one is a still image, not a video (#1258).
 */
const HEIF_BRANDS = ['mif1', 'msf1', 'miaf', 'heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'avif', 'avis', 'avci'];

/**
 * The length of the EBML variable-size integer whose first byte is `first`: its
 * leading zero bits, plus one. A zero byte starts no integer an EBML header
 * uses, so it gives 0.
 */
const vintLength = (first: number): number => (first === 0 ? 0 : Math.clz32(first) - 23);

/**
 * The document type an EBML header names, or `null` when the header isn't
 * whole inside `head` or doesn't name one. The header is the EBML element
 * (`1A 45 DF A3`), its size, then child elements, each an ID, a size and the
 * data; `DocType` is ID `42 82`. Matroska and WebM share the format, and only
 * this field tells them apart (#1258).
 */
function ebmlDocType(head: Uint8Array): string | null {
  if (!hasBytesAt(head, 0, [0x1a, 0x45, 0xdf, 0xa3]) || head.length < 5) {
    return null;
  }

  // Reads the size at `offset`, with its length marker cleared. Sizes past
  // 2^53 don't fit the header of a file this small, so they read as unknown.
  const readSize = (offset: number): { length: number; value: number } | null => {
    const length = offset < head.length ? vintLength(head[offset]) : 0;
    if (length === 0 || offset + length > head.length) {
      return null;
    }

    let value = head[offset] & (0xff >> length);
    for (let index = 1; index < length; index++) {
      value = value * 256 + head[offset + index];
    }

    return Number.isSafeInteger(value) ? { length, value } : null;
  };

  const headerSize = readSize(4);
  if (headerSize === null) {
    return null;
  }

  let offset = 4 + headerSize.length;
  const headerEnd = offset + headerSize.value;
  while (offset < headerEnd) {
    const idLength = offset < head.length ? vintLength(head[offset]) : 0;
    const size = idLength === 0 ? null : readSize(offset + idLength);
    if (size === null) {
      return null;
    }

    const dataStart = offset + idLength + size.length;
    const dataEnd = dataStart + size.value;
    if (dataEnd > head.length) {
      return null;
    }

    if (idLength === 2 && head[offset] === 0x42 && head[offset + 1] === 0x82) {
      return Buffer.from(head.subarray(dataStart, dataEnd)).toString('latin1').replace(/\0+$/, '');
    }

    offset = dataEnd;
  }

  return null;
}

/**
 * A bare MPEG audio frame header: eleven sync bits, then a version that isn't
 * the reserved `01` and a layer that isn't the reserved `00`. An AAC file's
 * ADTS header shares the sync bits but always has layer `00` (#1258).
 */
const isMpegAudioFrame: Signature = (head) =>
  head.length >= 2 &&
  head[0] === 0xff &&
  (head[1] & 0xe0) === 0xe0 &&
  (head[1] & 0x18) !== 0x08 &&
  (head[1] & 0x06) !== 0;

/**
 * What a file starts with, for each type the server accepts (#1258). It is a
 * table in the tree, not a dependency: the detection libraries are ESM-only,
 * and these eleven types are all the upload policy lets in.
 *
 * A match says the bytes belong to the type, not that the file is well formed.
 * It is what keeps a renamed file from being stored under a type it is not,
 * and then served inline under it.
 */
const SIGNATURES: Readonly<Record<string, Signature>> = {
  'image/jpeg': (head) => hasBytesAt(head, 0, [0xff, 0xd8, 0xff]),
  'image/png': (head) => hasBytesAt(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  'image/gif': (head) => hasTextAt(head, 0, 'GIF87a') || hasTextAt(head, 0, 'GIF89a'),
  'image/webp': (head) => hasTextAt(head, 0, 'RIFF') && hasTextAt(head, 8, 'WEBP'),
  'image/avif': isAvif,
  'application/pdf': (head) => hasTextAt(head, 0, '%PDF-'),

  // An ISO base media file that is not a HEIF image, AVIF or HEIC. Any other
  // brand passes: `isom`, `mp42`, `M4V ` and `qt  ` are all played as MP4.
  'video/mp4': (head) => hasTextAt(head, 4, 'ftyp') && head.length >= 12 && !hasBrand(head, HEIF_BRANDS),
  // An EBML header naming `webm`: a Matroska file has the same header, naming `matroska`.
  'video/webm': (head) => ebmlDocType(head) === 'webm',

  // An ID3 tag, or a bare frame.
  'audio/mpeg': (head) => hasTextAt(head, 0, 'ID3') || isMpegAudioFrame(head),
  'audio/ogg': (head) => hasTextAt(head, 0, 'OggS'),
  'audio/wav': (head) => hasTextAt(head, 0, 'RIFF') && hasTextAt(head, 8, 'WAVE'),
};

/**
 * Whether the first bytes of a file are those of `mimeType` (#1258). `head` is
 * up to {@link SIGNATURE_PROBE_BYTES} bytes, and fewer for a short file. A type
 * with no signature never matches, so a type the policy later allows is refused
 * until it has a row here.
 */
export function matchesFileSignature(head: Uint8Array, mimeType: string): boolean {
  return Object.hasOwn(SIGNATURES, mimeType) && SIGNATURES[mimeType](head);
}

/** The first `bytes` bytes of a file, or all of it when it is shorter. */
export async function readFileHead(path: string, bytes = SIGNATURE_PROBE_BYTES): Promise<Uint8Array> {
  const handle = await open(path, 'r');

  try {
    const buffer = new Uint8Array(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);

    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}
