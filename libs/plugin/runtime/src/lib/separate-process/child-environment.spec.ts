import { CHILD_ENVIRONMENT_ALLOWLIST, childEnvironment, childForkOptions } from './child-environment';

describe("what the server starts a plugin's separate process with (#197)", () => {
  const serverEnvironment: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    TZ: 'Europe/Berlin',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
    DATABASE_URL: 'postgresql://server:secret@127.0.0.1:5432/bge',
    REDIS_URL: 'redis://127.0.0.1:6379',
    NODE_OPTIONS: '--max-old-space-size=4096 --require ./preload.js',
    DATA_ENCRYPTION_KEY: 'the-servers-own-key',
    BETTER_AUTH_SECRET: 'a-session-secret',
    PATH: '/usr/local/bin:/usr/bin',
    HOME: '/home/bge',
  };

  it('childEnvironment drops DATABASE_URL, REDIS_URL and NODE_OPTIONS', () => {
    const environment = childEnvironment(serverEnvironment);

    expect(environment).not.toHaveProperty('DATABASE_URL');
    expect(environment).not.toHaveProperty('REDIS_URL');
    expect(environment).not.toHaveProperty('NODE_OPTIONS');
  });

  it('keeps the allowlisted variables and nothing else, whatever the server holds', () => {
    expect(childEnvironment(serverEnvironment)).toEqual({
      NODE_ENV: 'production',
      TZ: 'Europe/Berlin',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
    });
    expect([...CHILD_ENVIRONMENT_ALLOWLIST]).toEqual(['NODE_ENV', 'TZ', 'LANG', 'LC_ALL']);
  });

  it('leaves out an allowlisted variable the server has not set, rather than pass it as undefined', () => {
    const environment = childEnvironment({ NODE_ENV: 'test', TZ: undefined, DATABASE_URL: 'postgresql://x' });

    expect(environment).toEqual({ NODE_ENV: 'test' });
    expect(Object.keys(environment)).toEqual(['NODE_ENV']);
  });

  it("builds a new record, so nothing added to the server's environment later reaches it", () => {
    const environment = childEnvironment(serverEnvironment);

    expect(environment).not.toBe(serverEnvironment);
    expect(Object.getPrototypeOf(environment)).toBe(Object.prototype);
  });

  it('childForkOptions equals the exact tuple, with cwd at the real root', () => {
    const realRootDir = '/var/lib/bge/plugins/sample/0f3a';

    expect(childForkOptions(realRootDir, 256)).toEqual({
      cwd: realRootDir,
      execArgv: ['--permission', `--allow-fs-read=${realRootDir}`, '--max-old-space-size=256'],
      env: childEnvironment(process.env),
      serialization: 'advanced',
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
  });

  it("passes the server's own environment through the allowlist, never as it is", () => {
    const before = process.env['DATABASE_URL'];
    process.env['DATABASE_URL'] = 'postgresql://server:secret@127.0.0.1:5432/bge';

    try {
      const { env } = childForkOptions('/plugins/sample/0f3a', 64);

      expect(env).not.toHaveProperty('DATABASE_URL');
      expect(Object.keys(env ?? {}).every((name) => CHILD_ENVIRONMENT_ALLOWLIST.some((kept) => kept === name))).toBe(
        true,
      );
    } finally {
      if (before === undefined) {
        delete process.env['DATABASE_URL'];
      } else {
        process.env['DATABASE_URL'] = before;
      }
    }
  });

  // Node reads a `*` in --allow-fs-read as a wildcard, so such a root would
  // open the child more than its own artifact directory.
  it("refuses a root whose path holds a '*', which would open more than the one folder", () => {
    expect(() => childForkOptions('/plugins/*/0f3a', 256)).toThrow("holds a '*'");
    expect(() => childForkOptions('/plugins/sample*', 256)).toThrow("holds a '*'");
  });

  it('takes the memory cap it is given', () => {
    expect(childForkOptions('/plugins/sample/0f3a', 512).execArgv).toEqual([
      '--permission',
      '--allow-fs-read=/plugins/sample/0f3a',
      '--max-old-space-size=512',
    ]);
  });
});
