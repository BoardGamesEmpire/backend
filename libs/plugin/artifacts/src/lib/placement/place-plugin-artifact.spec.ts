import type { DatabaseService } from '@bge/database';
import { PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS } from '@bge/plugin';
import { createMockDatabaseService } from '@bge/testing';
import { buildPluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { placePluginArtifact, placePluginArtifactUnderLock } from './place-plugin-artifact';

// The real rename, behind a mock one test races.
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual('node:fs/promises');
  return { ...actual, rename: jest.fn(actual.rename) };
});

const { rename: actualRename, rmdir: actualRmdir } =
  jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises');

describe('placePluginArtifact (#1094)', () => {
  let root: string;
  const sha256 = buildPluginArtifactSha256('a');

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'bge-place-'));
  });

  afterEach(async () => {
    jest.mocked(rename).mockReset().mockImplementation(actualRename);
    await rm(root, { recursive: true, force: true });
  });

  const extracted = async (name: string, content: string) => {
    const dir = join(root, '.incoming', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'manifest.json'), content);
    return dir;
  };

  const exists = async (path: string) =>
    stat(path).then(
      () => true,
      () => false,
    );

  it('refuses a slug directory that is a symbolic link, and moves nothing through it (#1094)', async () => {
    // The loader refuses an artifact behind a linked slug directory, and the
    // sweep never follows a link, so one placed through it would sit outside
    // the root, unloadable and never swept.
    const elsewhere = await mkdtemp(join(tmpdir(), 'bge-place-elsewhere-'));
    try {
      await symlink(elsewhere, join(root, 'acme.demo-sink'));
      const dir = await extracted('one', 'first');

      await expect(placePluginArtifact(dir, root, 'acme.demo-sink', sha256)).rejects.toThrow('symbolic link');

      expect(await readdir(elsewhere)).toEqual([]);
      expect(await exists(dir)).toBe(true);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('places an extracted artifact at <root>/<slug>/<sha256> (#1094)', async () => {
    const dir = await extracted('one', 'first');

    await expect(placePluginArtifact(dir, root, 'acme.demo-sink', sha256)).resolves.toBe('placed');

    expect(await readFile(join(root, 'acme.demo-sink', sha256, 'manifest.json'), 'utf8')).toBe('first');
    expect(await exists(dir)).toBe(false);
  });

  it('places once and leaves the second identical copy to its caller (#1094, #1180)', async () => {
    const first = await extracted('one', 'same');
    const second = await extracted('two', 'same');

    const answers = await Promise.all([
      placePluginArtifact(first, root, 'acme.demo-sink', sha256),
      placePluginArtifact(second, root, 'acme.demo-sink', sha256),
    ]);

    expect([...answers].sort()).toEqual(['already-present', 'placed']);
    const loser = answers[0] === 'already-present' ? first : second;
    // Deleted by whoever extracted it, once the lock is released.
    expect(await exists(loser)).toBe(true);
    expect(await readFile(join(root, 'acme.demo-sink', sha256, 'manifest.json'), 'utf8')).toBe('same');
  });

  it('touches an already-present directory so the sweep spares it (#1094)', async () => {
    await placePluginArtifact(await extracted('one', 'same'), root, 'acme.demo-sink', sha256);
    const target = join(root, 'acme.demo-sink', sha256);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(target, twoHoursAgo, twoHoursAgo);

    await expect(placePluginArtifact(await extracted('two', 'same'), root, 'acme.demo-sink', sha256)).resolves.toBe(
      'already-present',
    );

    expect(Date.now() - (await stat(target)).mtimeMs).toBeLessThan(60_000);
  });

  it('makes the slug directory again and retries once when something removed it before the rename (#1094)', async () => {
    const dir = await extracted('one', 'first');
    jest.mocked(rename).mockImplementationOnce(async (from, to) => {
      // Something else, such as a manual rmdir, removes the slug directory between the mkdir and the rename.
      await actualRmdir(join(root, 'acme.demo-sink'));
      return actualRename(from, to);
    });

    await expect(placePluginArtifact(dir, root, 'acme.demo-sink', sha256)).resolves.toBe('placed');

    expect(await readFile(join(root, 'acme.demo-sink', sha256, 'manifest.json'), 'utf8')).toBe('first');
    expect(await exists(dir)).toBe(false);
    expect(rename).toHaveBeenCalledTimes(2);
  });

  it('refuses a slug directory that came back as a symbolic link before the retry (#1180)', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'bge-place-elsewhere-'));
    try {
      const dir = await extracted('one', 'first');
      jest.mocked(rename).mockImplementationOnce(async () => {
        await actualRmdir(join(root, 'acme.demo-sink'));
        await symlink(elsewhere, join(root, 'acme.demo-sink'));
        throw Object.assign(new Error('no such directory'), { code: 'ENOENT' });
      });

      await expect(placePluginArtifact(dir, root, 'acme.demo-sink', sha256)).rejects.toThrow('symbolic link');

      expect(await readdir(elsewhere)).toEqual([]);
      expect(await exists(dir)).toBe(true);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('lets a second failure of the rename propagate (#1094)', async () => {
    // Nothing was extracted there, so both attempts fail.
    await expect(
      placePluginArtifact(join(root, '.incoming', 'missing'), root, 'acme.demo-sink', sha256),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    expect(rename).toHaveBeenCalledTimes(2);
  });

  it('keeps different checksums of one slug side by side (#1094)', async () => {
    await placePluginArtifact(await extracted('one', 'a'), root, 'acme.demo-sink', sha256);

    await expect(
      placePluginArtifact(await extracted('two', 'b'), root, 'acme.demo-sink', buildPluginArtifactSha256('b')),
    ).resolves.toBe('placed');
  });

  it.each(['..', '../x', 'a/b', '', 'UPPER'])(
    'throws for the slug %j instead of leaving the root (#1094)',
    async (slug) => {
      const dir = await extracted('one', 'a');

      await expect(placePluginArtifact(dir, root, slug, sha256)).rejects.toThrow('not a plugin slug');
      expect(await exists(dir)).toBe(true);
    },
  );
});

describe('placePluginArtifactUnderLock (#1180)', () => {
  let root: string;
  const sha256 = buildPluginArtifactSha256('a');

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'bge-place-lock-'));
  });

  afterEach(async () => {
    jest.mocked(rename).mockReset().mockImplementation(actualRename);
    await rm(root, { recursive: true, force: true });
  });

  it("places under the checksum's lock (#1180)", async () => {
    const dir = join(root, '.incoming', 'one');
    await mkdir(dir, { recursive: true });
    const order: string[] = [];
    const db = createMockDatabaseService();
    db.$transaction.mockImplementation(async (cb) => {
      const answer = await cb(db);
      order.push('commit');
      return answer;
    });
    db.$executeRaw.mockImplementation((async (_query: unknown, name: string) => {
      order.push(`lock ${name}`);
      return 0;
    }) as never);
    jest.mocked(rename).mockImplementation(async (from, to) => {
      order.push('rename');
      return actualRename(from, to);
    });

    await expect(
      placePluginArtifactUnderLock(db as unknown as DatabaseService, dir, root, 'acme.demo-sink', sha256),
    ).resolves.toBe('placed');

    expect(order).toEqual([`lock bge:plugin-artifact:${sha256}`, 'rename', 'commit']);
    // Read Committed: each statement after the wait needs a fresh snapshot.
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS,
    });
  });
});
