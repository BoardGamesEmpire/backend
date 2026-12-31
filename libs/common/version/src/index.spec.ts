import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BGE_VERSION, serverVersion } from './index';

/** The root package.json, whose version is the server's. */
const rootManifest = join(__dirname, '..', '..', '..', '..', 'package.json');

describe('BGE_VERSION', () => {
  it("is the root package.json's version, stamped at build time", () => {
    const { version } = JSON.parse(readFileSync(rootManifest, 'utf8')) as { version: string };

    expect(BGE_VERSION).toBe(version);
  });
});

describe('serverVersion (#2018)', () => {
  it.each(['0.1.0', '1.2.3', '0.0.1', '0.0.0-rc.1'])('is the version a build was stamped with: %s', (stamped) => {
    expect(serverVersion(stamped)).toBe(stamped);
  });

  it('is undefined at 0.0.0, which the workspace carries before the first release', () => {
    expect(serverVersion('0.0.0')).toBeUndefined();
  });

  it("reads this build's own stamp by default", () => {
    expect(serverVersion()).toBe(serverVersion(BGE_VERSION));
  });
});
