import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_IMAGE_HEADER_BYTES, readImageDimensions } from './image-dimensions';

/** A 1×1 PNG, the smallest file `image-size` reads a size from. */
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * A JPEG whose size comes after `metadataBytes` (about) of APP2 segments, as a
 * large ICC profile split over several of them puts it: SOI, the segments,
 * then a baseline frame header for a 640×480 image.
 */
function jpegWithMetadata(metadataBytes: number): Buffer {
  const segmentData = 0xffff - 2;
  const segments: Buffer[] = [];
  for (let written = 0; written < metadataBytes; written += segmentData) {
    segments.push(Buffer.from([0xff, 0xe2, 0xff, 0xff]), Buffer.alloc(segmentData));
  }

  const frame = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, ...Buffer.alloc(9)]);

  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, frame, Buffer.from([0xff, 0xd9])]);
}

describe('readImageDimensions (#1258)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bge-image-dimensions-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the width and height of a PNG from its file', async () => {
    const path = join(dir, 'pixel.png');
    await writeFile(path, ONE_PIXEL_PNG);

    await expect(readImageDimensions(path)).resolves.toEqual({ width: 1, height: 1 });
  });

  it('reads a JPEG whose size comes after more than 512 KiB of metadata', async () => {
    const path = join(dir, 'icc.jpg');
    await writeFile(path, jpegWithMetadata(600 * 1024));

    await expect(readImageDimensions(path)).resolves.toEqual({ width: 640, height: 480 });
  });

  it('answers null for a JPEG whose size comes after more metadata than it reads', async () => {
    const path = join(dir, 'huge-icc.jpg');
    await writeFile(path, jpegWithMetadata(MAX_IMAGE_HEADER_BYTES));

    await expect(readImageDimensions(path)).resolves.toBeNull();
  });

  it('answers null for a file that is not an image, so a PDF has no dimensions', async () => {
    const path = join(dir, 'doc.pdf');
    await writeFile(path, '%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

    await expect(readImageDimensions(path)).resolves.toBeNull();
  });

  it('answers null for an image cut off before its size', async () => {
    const path = join(dir, 'cut.png');
    await writeFile(path, ONE_PIXEL_PNG.subarray(0, 12));

    await expect(readImageDimensions(path)).resolves.toBeNull();
  });

  it('answers null for an empty file', async () => {
    const path = join(dir, 'empty');
    await writeFile(path, Buffer.alloc(0));

    await expect(readImageDimensions(path)).resolves.toBeNull();
  });

  it('answers null for a path with no file, rather than throwing', async () => {
    await expect(readImageDimensions(join(dir, 'missing'))).resolves.toBeNull();
  });
});
