import { open } from 'node:fs/promises';

/**
 * How many bytes from the start of a file decide its type: the longest
 * signature below ends at byte 12, and the rest is room for a tag in front of
 * an MPEG frame (#1258).
 */
export const SIGNATURE_PROBE_BYTES = 64;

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
 * brands inside `head` are read; the 64 bytes hold twelve compatible ones.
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

  // An ISO base media file that is not an AVIF image. Any other brand passes:
  // `isom`, `mp42`, `M4V ` and `qt  ` are all played as MP4.
  'video/mp4': (head) => hasTextAt(head, 4, 'ftyp') && head.length >= 12 && !isAvif(head),
  'video/webm': (head) => hasBytesAt(head, 0, [0x1a, 0x45, 0xdf, 0xa3]),

  // An ID3 tag, or a bare frame: eleven sync bits, a 0xFF byte then the top
  // three bits of the next.
  'audio/mpeg': (head) =>
    hasTextAt(head, 0, 'ID3') || (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0),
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
