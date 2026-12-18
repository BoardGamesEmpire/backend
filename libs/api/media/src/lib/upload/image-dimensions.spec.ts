import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readImageDimensions } from './image-dimensions';

/** A 1×1 PNG, the smallest file `image-size` reads a size from. */
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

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
