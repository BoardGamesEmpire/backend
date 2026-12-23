import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const LAUNCHER = join(__dirname, '../../bin/bge-plugin.js');

describe('the bge-plugin launcher (#1873)', () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bge-launcher-spec-'));
  });

  afterAll(async () => {
    await rm(root, { force: true, recursive: true });
  });

  /**
   * A copy of the launcher in a package of its own, so whether this checkout's
   * toolkit is built has no say. `built` is the code of `dist/bin/bge-plugin.js`,
   * when there is one.
   */
  const installLauncher = async (built?: string): Promise<string> => {
    const packageDir = await mkdtemp(join(root, 'package-'));
    const launcher = join(packageDir, 'bin/bge-plugin.js');
    const files: Record<string, string> = { 'package.json': '{"type":"module"}' };

    if (built !== undefined) {
      files['dist/bin/bge-plugin.js'] = built;
    }

    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(packageDir, path)), { recursive: true });
      await writeFile(join(packageDir, path), content);
    }

    await mkdir(dirname(launcher), { recursive: true });
    await copyFile(LAUNCHER, launcher);

    return launcher;
  };

  const run = (launcher: string, args: readonly string[]) =>
    spawnSync(process.execPath, [launcher, ...args], { encoding: 'utf8' });

  it('says how to build the CLI when it is not built yet (#1873)', async () => {
    const result = run(await installLauncher(), []);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('npm run nx -- build plugin-toolkit');
  });

  it('runs the built CLI with the arguments it was given (#1873)', async () => {
    const built = 'process.stdout.write(JSON.stringify(process.argv.slice(2))); process.exitCode = 3;';

    const result = run(await installLauncher(built), ['validate', 'x']);

    expect(result.status).toBe(3);
    expect(result.stdout).toBe('["validate","x"]');
  });
});
