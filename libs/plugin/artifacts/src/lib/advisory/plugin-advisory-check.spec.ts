import { LOCKFILE_MAX_BYTES } from '@boardgamesempire/plugin-analysis';
import type { PluginArtifactDirectory } from '@boardgamesempire/plugin-contract';
import { buildPluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { Logger } from '@nestjs/common';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NpmAdvisoryClient } from './npm-advisory.client';
import { PluginAdvisoryCheck } from './plugin-advisory-check';

describe('PluginAdvisoryCheck (#1095)', () => {
  const sha256 = buildPluginArtifactSha256('a');

  let rootDir: string;
  let lockfilePath: string;
  let directory: PluginArtifactDirectory;
  let client: { lookUp: jest.Mock };
  let warn: jest.SpyInstance;
  let check: PluginAdvisoryCheck;

  const lockfile = (packages: Record<string, unknown>, lockfileVersion = 3) =>
    JSON.stringify({ lockfileVersion, packages });

  const installed = { 'node_modules/lodash': { version: '4.17.15' } };

  const unreadable = { outcome: 'Failed', failure: 'LockfileUnreadable', upstreamStatus: null };

  beforeEach(async () => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    rootDir = await mkdtemp(join(tmpdir(), 'bge-advisory-check-'));
    lockfilePath = join(rootDir, 'package-lock.json');
    directory = {
      slug: 'acme.demo-sink',
      sha256,
      rootDir,
      manifestPath: join(rootDir, 'manifest.json'),
      packageJsonPath: join(rootDir, 'package.json'),
    };
    client = { lookUp: jest.fn().mockResolvedValue({ outcome: 'Checked', findings: [] }) };
    check = new PluginAdvisoryCheck(client as unknown as NpmAdvisoryClient);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('asks about the locked packages, and answers what the client found (#1095)', async () => {
    await writeFile(lockfilePath, lockfile(installed));

    await expect(check.run(directory)).resolves.toEqual({ outcome: 'Checked', findings: [] });

    expect(client.lookUp).toHaveBeenCalledWith(new Map([['lodash', ['4.17.15']]]));
  });

  it('a development dependency is not sent to npm (#1095)', async () => {
    await writeFile(lockfilePath, lockfile({ ...installed, 'node_modules/jest': { version: '29.0.0', dev: true } }));

    await check.run(directory);

    expect([...client.lookUp.mock.calls[0][0].keys()]).toEqual(['lodash']);
  });

  it('answers NoLockfile when there is none (#1095)', async () => {
    await expect(check.run(directory)).resolves.toEqual({ outcome: 'NoLockfile' });

    expect(client.lookUp).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers NothingToCheck for a lockfile with only development dependencies (#1095)', async () => {
    await writeFile(lockfilePath, lockfile({ 'node_modules/jest': { version: '29.0.0', dev: true } }));

    await expect(check.run(directory)).resolves.toEqual({ outcome: 'NothingToCheck' });

    expect(client.lookUp).not.toHaveBeenCalled();
  });

  it.each([
    ['a version 1 lockfile', () => writeFile(lockfilePath, lockfile(installed, 1))],
    ['a folder by that name', () => mkdir(lockfilePath)],
    [
      'a symbolic link by that name',
      async () => {
        await writeFile(join(rootDir, 'elsewhere.json'), lockfile(installed));
        await symlink(join(rootDir, 'elsewhere.json'), lockfilePath);
      },
    ],
    [
      'a file over the size limit',
      async () => {
        await writeFile(lockfilePath, lockfile(installed));
        // Padded with spaces to stay valid JSON: only its size refuses it.
        await writeFile(lockfilePath, ' '.repeat(LOCKFILE_MAX_BYTES), { flag: 'a' });
      },
    ],
    [
      'a sparse 100 MB file',
      async () => {
        await writeFile(lockfilePath, '');
        await truncate(lockfilePath, 100 * 1024 * 1024);
      },
    ],
  ])('fails the check on %s (#1095)', async (_label, arrange) => {
    await arrange();

    await expect(check.run(directory)).resolves.toEqual(unreadable);

    expect(client.lookUp).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toHaveLength(1);
    expect(warn.mock.calls[0][0]).toContain('LockfileUnreadable');
  });

  it('reads a file of exactly the size limit (#1095)', async () => {
    const text = lockfile(installed);
    await writeFile(lockfilePath, text + ' '.repeat(LOCKFILE_MAX_BYTES - Buffer.byteLength(text)));

    await expect(check.run(directory)).resolves.toEqual({ outcome: 'Checked', findings: [] });
  });
});
