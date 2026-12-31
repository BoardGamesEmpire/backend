import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BGE_VERSION, serverVersion } from './index';

/** The root package.json, whose version is the server's. */
const rootManifest = join(__dirname, '..', '..', '..', '..', 'package.json');

describe('BGE_VERSION', () => {
  // What `generate` stamped before this run, with the environment it ran in.
  it("is the version the build was given, or else a dev build of the patch after the root package.json's (#2076)", () => {
    const { version } = JSON.parse(readFileSync(rootManifest, 'utf8')) as { version: string };
    const [major, minor, patch] = version.split('.').map(Number);

    expect(BGE_VERSION).toBe(process.env['BGE_BUILD_VERSION'] || `${major}.${minor}.${patch + 1}-dev`);
  });
});

describe('serverVersion (#2018)', () => {
  it.each(['0.1.0', '1.2.3', '0.0.1', '0.0.0-rc.1', '0.5.1-edge.25', '0.5.1-dev'])(
    'is the version a build was stamped with: %s',
    (stamped) => {
      expect(serverVersion(stamped)).toBe(stamped);
    },
  );

  it('is undefined at 0.0.0, which the workspace carries before the first release', () => {
    expect(serverVersion('0.0.0')).toBeUndefined();
  });

  it("reads this build's own stamp by default", () => {
    expect(serverVersion()).toBe(serverVersion(BGE_VERSION));
  });
});
