import { imageSizeFromFile } from 'image-size/fromFile';

/**
 * The width and height of the image at `path`, read from its staged file so
 * the bytes are never held in memory (#1258). `null` when the file is not an
 * image `image-size` reads, or is cut off before its size: a document has no
 * dimensions, and a header that does not parse gives none. Whether that
 * refuses the upload is the caller's to say.
 */
export async function readImageDimensions(path: string): Promise<{ height: number; width: number } | null> {
  try {
    const { width, height } = await imageSizeFromFile(path);

    return Number.isInteger(width) && Number.isInteger(height) ? { height, width } : null;
  } catch {
    return null;
  }
}
