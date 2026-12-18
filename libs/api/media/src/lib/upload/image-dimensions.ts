import { imageSize } from 'image-size';
import { open } from 'node:fs/promises';

/** The first read: enough for nearly every image, as `image-size`'s own file reader assumes. */
const FIRST_READ_BYTES = 512 * 1024;

/**
 * The most of a file read for its size. A JPEG's size comes after its
 * metadata segments, and a large ICC profile, extended XMP or Photoshop data
 * can push it past the first read (#1258). Past this, the image is refused.
 */
export const MAX_IMAGE_HEADER_BYTES = 16 * 1024 * 1024;

/**
 * The width and height of the image at `path`, read from its staged file so
 * the bytes are never held in memory whole (#1258). `null` when the file is
 * not an image `image-size` reads, or is cut off before its size: a document
 * has no dimensions, and a header that does not parse gives none. Whether that
 * refuses the upload is the caller's to say.
 *
 * The first read covers 512 KiB. Only an image whose size isn't in it is read
 * again, up to {@link MAX_IMAGE_HEADER_BYTES}.
 */
export async function readImageDimensions(path: string): Promise<{ height: number; width: number } | null> {
  for (const bytes of [FIRST_READ_BYTES, MAX_IMAGE_HEADER_BYTES]) {
    const head = await readHead(path, bytes);
    if (head === null) {
      return null;
    }

    const dimensions = sizeOf(head);
    if (dimensions !== null || head.length < bytes) {
      return dimensions;
    }
  }

  return null;
}

/** Up to `bytes` from the start of the file, or `null` when it can't be read. */
async function readHead(path: string, bytes: number): Promise<Uint8Array | null> {
  try {
    const handle = await open(path, 'r');

    try {
      const { size } = await handle.stat();
      const buffer = new Uint8Array(Math.min(size, bytes));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);

      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function sizeOf(head: Uint8Array): { height: number; width: number } | null {
  try {
    const { width, height } = imageSize(head);

    return Number.isInteger(width) && Number.isInteger(height) ? { height, width } : null;
  } catch {
    return null;
  }
}
