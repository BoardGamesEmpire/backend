import type { AddressInfo, Socket } from 'node:net';
import { createServer } from 'node:net';
import { Client, Pool } from 'pg';
import { connectionStringParams, databasePoolConfig } from './pool-config';
import { isDatabaseUnavailableError } from './utils/database-unavailable';

describe('databasePoolConfig (#1442)', () => {
  it('pins the database session to UTC', () => {
    const config = databasePoolConfig('postgres://u:p@h:5432/db', {});

    expect(config.options).toBe('-c TimeZone=UTC');
    expect(config.connectionString).toBe('postgres://u:p@h:5432/db');
  });

  it('keeps the URL unchanged when it carries no options', () => {
    const url = 'postgres://u:p@h/db?schema=public&sslmode=require';

    expect(databasePoolConfig(url, {}).connectionString).toBe(url);
  });

  it('moves the URL options ahead of the pin, so the pin wins', () => {
    const config = databasePoolConfig('postgres://u:p@h/db?options=-c%20search_path%3Dx&schema=public', {});
    const params = new URL(config.connectionString ?? '').searchParams;

    expect(config.options).toBe('-c search_path=x -c TimeZone=UTC');
    expect(params.has('options')).toBe(false);
    expect(params.get('schema')).toBe('public');
  });

  it('overrides a TimeZone the URL asks for', () => {
    const config = databasePoolConfig('postgres://u:p@h/db?options=-c%20TimeZone%3DAmerica%2FLos_Angeles', {});

    expect(config.options?.endsWith('-c TimeZone=UTC')).toBe(true);
  });

  it('carries PGOPTIONS when the URL has none', () => {
    const config = databasePoolConfig('postgres://u:p@h/db', { PGOPTIONS: '-c statement_timeout=5000' });

    expect(config.options).toBe('-c statement_timeout=5000 -c TimeZone=UTC');
  });

  it('prefers the URL options over PGOPTIONS, as node-postgres does', () => {
    const config = databasePoolConfig('postgres://u:p@h/db?options=-c%20search_path%3Dx', {
      PGOPTIONS: '-c statement_timeout=5000',
    });

    expect(config.options).toBe('-c search_path=x -c TimeZone=UTC');
  });

  it('keeps the last options when the URL repeats it, as node-postgres does', () => {
    const config = databasePoolConfig(
      'postgres://u:p@h/db?options=-c%20search_path%3Da&options=-c%20search_path%3Db',
      {},
    );

    expect(config.options).toBe('-c search_path=b -c TimeZone=UTC');
    expect(new URL(config.connectionString ?? '').searchParams.has('options')).toBe(false);
  });

  it('falls back to PGOPTIONS when the URL options are empty, as node-postgres does', () => {
    const config = databasePoolConfig('postgres://u:p@h/db?options=&schema=public', {
      PGOPTIONS: '-c statement_timeout=5000',
    });

    expect(config.options).toBe('-c statement_timeout=5000 -c TimeZone=UTC');
    expect(new URL(config.connectionString ?? '').searchParams.has('options')).toBe(false);
  });

  // `new URL` refuses a URL with credentials and no host, and its error keeps
  // the whole string, password included (#1442).
  it('keeps a socket-form URL unchanged when it carries no options', () => {
    const url = 'postgres://u:p@/db?host=/var/run/postgresql';

    expect(databasePoolConfig(url, {}).connectionString).toBe(url);
  });

  it('moves the options out of a socket-form URL', () => {
    const config = databasePoolConfig('postgres://u:p@/db?host=/var/run/postgresql&options=-c%20search_path%3Dx', {});

    expect(config.connectionString).toBe('postgres://u:p@/db?host=/var/run/postgresql');
    expect(config.options).toBe('-c search_path=x -c TimeZone=UTC');
  });

  // node-postgres runs encodeURI over a string that holds a raw space, so a
  // param re-encoded as %2F would reach it as the literal text, not a path.
  it('keeps every other param as written, so the driver still reads a socket host', () => {
    const config = databasePoolConfig(
      'postgres://u:p q@localhost/db?host=/var/run/postgresql&options=-c%20search_path%3Dx&application_name=a:b',
      {},
    );

    expect(config.connectionString).toBe('postgres://u:p q@localhost/db?host=/var/run/postgresql&application_name=a:b');
    expect(new Client(config).host).toBe('/var/run/postgresql');
  });

  it('removes an options param whose name is percent-encoded, as node-postgres reads it', () => {
    const config = databasePoolConfig('postgres://u:p@h/db?option%73=-c%20search_path%3Dx&schema=public', {});

    expect(config.connectionString).toBe('postgres://u:p@h/db?schema=public');
    expect(config.options).toBe('-c search_path=x -c TimeZone=UTC');
  });

  it('leaves no ? behind when options was the only param', () => {
    expect(databasePoolConfig('postgres://u:p@h/db?options=-c%20search_path%3Dx', {}).connectionString).toBe(
      'postgres://u:p@h/db',
    );
  });

  it('bounds a connect at 10 seconds (#447)', () => {
    expect(databasePoolConfig('postgres://u:p@h/db', {}).connectionTimeoutMillis).toBe(10_000);
  });

  // A server that accepts the connection and never answers, as a database that
  // hangs instead of refusing does. The bound is shortened so the case stays
  // quick; the error is the one the 10 s bound raises (#447).
  it('rejects a connect the server never answers once the bound passes, as an outage (#447)', async () => {
    const held: Socket[] = [];
    const server = createServer((socket) => held.push(socket));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const pool = new Pool({
      ...databasePoolConfig(`postgres://u:p@127.0.0.1:${port}/db`, {}),
      connectionTimeoutMillis: 200,
    });

    let timer: NodeJS.Timeout | undefined;
    try {
      const started = Date.now();
      // Raced against a timer so a connect that never rejects fails the case
      // here, and the cleanup below still runs.
      const neverTimedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the connect never timed out')), 2_000);
      });
      const error = await Promise.race([
        pool.connect().then(
          () => {
            throw new Error('expected the connect to reject');
          },
          (rejection: unknown) => rejection,
        ),
        neverTimedOut,
      ]);

      expect(Date.now() - started).toBeLessThan(2_000);
      expect((error as Error).message).toBe('Connection terminated due to connection timeout');
      expect(isDatabaseUnavailableError(error)).toBe(true);
    } finally {
      clearTimeout(timer);
      // A pending connect ends only when its socket does, and end() waits for
      // it, so a failed assertion would otherwise hang the case.
      held.forEach((socket) => socket.destroy());
      await pool.end().catch(() => undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('connectionStringParams (#1442)', () => {
  it('reads the params of a socket-form URL, which new URL refuses', () => {
    expect(connectionStringParams('postgres://u:p@/db?host=/var/run/postgresql&schema=bge').get('schema')).toBe('bge');
  });

  it('reads no params after a #, as node-postgres does', () => {
    expect([...connectionStringParams('postgres://u:p@h/db#x?schema=bge').keys()]).toEqual([]);
  });
});
