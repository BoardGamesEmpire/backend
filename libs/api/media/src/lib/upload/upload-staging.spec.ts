import type { MediaConfig } from '@bge/storage';
import type { ConfigService } from '@nestjs/config';
import { createId } from '@paralleldrive/cuid2';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STAGING_FOLDER, UploadStaging } from './upload-staging';

function makeConfig(localDiskRoot: string): ConfigService {
  const media = { localDiskRoot } as MediaConfig;

  return { getOrThrow: jest.fn().mockReturnValue(media) } as unknown as ConfigService;
}

describe('UploadStaging (#62)', () => {
  let root: string;
  let staging: UploadStaging;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'bge-staging-'));
    staging = new UploadStaging(makeConfig(root));
  });

  afterEach(async () => {
    await chmod(root, 0o700).catch(() => undefined);
    await chmod(join(root, STAGING_FOLDER), 0o700).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  it('stages uploads in .uploads under the media root (#62)', () => {
    expect(staging.dir).toBe(join(root, '.uploads'));
  });

  it('creates the staging folder at boot (#62)', async () => {
    await staging.onModuleInit();

    await expect(stat(staging.dir)).resolves.toMatchObject({});
    expect((await stat(staging.dir)).isDirectory()).toBe(true);
  });

  it('keeps a staging folder that already exists, and what is in it (#62)', async () => {
    const id = createId();
    await mkdir(staging.dir);
    await writeFile(join(staging.dir, id), 'partial');

    await staging.onModuleInit();

    await expect(readdir(staging.dir)).resolves.toEqual([id]);
  });

  // A media root the server can't write to fails the boot with the folder's
  // name, rather than the first upload with a 500 (#62).
  it('fails the boot naming .uploads when the media root is read-only (#62)', async () => {
    await chmod(root, 0o500);

    await expect(staging.onModuleInit()).rejects.toThrow(join(root, '.uploads'));
  });

  it('fails the boot naming .uploads when the staging folder is read-only (#62)', async () => {
    await mkdir(staging.dir);
    await chmod(staging.dir, 0o500);

    await expect(staging.onModuleInit()).rejects.toThrow(join(root, '.uploads'));
  });

  it("gives an upload's staged file inside the staging folder (#62)", () => {
    const id = createId();

    expect(staging.pathFor(id)).toBe(join(root, '.uploads', id));
  });

  it.each(['../x', 'a/b', '.', '..', '', 'UPPER', '1abc', 'a'.repeat(33), `${createId()}.part`])(
    'refuses a path for an id that is not an upload id (#62): %p',
    (id) => {
      expect(() => staging.pathFor(id)).toThrow();
    },
  );

  it('removes a staged file (#62)', async () => {
    const id = createId();
    await mkdir(staging.dir);
    await writeFile(staging.pathFor(id), 'partial');

    await staging.remove(id);

    await expect(readdir(staging.dir)).resolves.toEqual([]);
  });

  it('removes a staged file that is already gone without failing (#62)', async () => {
    await staging.onModuleInit();

    await expect(staging.remove(createId())).resolves.toBeUndefined();
  });

  it('lists only staged files last written before the cutoff (#62)', async () => {
    await staging.onModuleInit();
    const old = createId();
    const fresh = createId();
    const cutoff = new Date('2026-12-18T12:00:00Z');
    await writeFile(staging.pathFor(old), 'old');
    await writeFile(staging.pathFor(fresh), 'fresh');
    await utimes(staging.pathFor(old), new Date('2026-12-18T11:00:00Z'), new Date('2026-12-18T11:00:00Z'));
    await utimes(staging.pathFor(fresh), new Date('2026-12-18T13:00:00Z'), new Date('2026-12-18T13:00:00Z'));

    await expect(staging.listStagedIds(cutoff)).resolves.toEqual([old]);
  });

  // A later upload protocol may leave other names in the folder (#62); only a
  // file named like an upload id is ever handed back, so nothing else reaches
  // `pathFor` or a delete.
  it('lists no entry that is not named like an upload id (#62)', async () => {
    await staging.onModuleInit();
    const id = createId();
    const past = new Date('2026-12-18T11:00:00Z');
    for (const name of [id, `${id}.json`, 'README', 'UPPER']) {
      await writeFile(join(staging.dir, name), 'x');
      await utimes(join(staging.dir, name), past, past);
    }

    const folder = join(staging.dir, createId());
    await mkdir(folder);
    await utimes(folder, past, past);

    await expect(staging.listStagedIds(new Date('2026-12-18T12:00:00Z'))).resolves.toEqual([id]);
  });

  it('lists nothing when the staging folder does not exist yet (#62)', async () => {
    await expect(staging.listStagedIds(new Date())).resolves.toEqual([]);
  });
});
