import { databasePoolConfig } from './pool-config';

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

    expect(config.connectionString).toBe('postgres://u:p@/db?host=%2Fvar%2Frun%2Fpostgresql');
    expect(config.options).toBe('-c search_path=x -c TimeZone=UTC');
  });

  it('leaves no ? behind when options was the only param', () => {
    expect(databasePoolConfig('postgres://u:p@h/db?options=-c%20search_path%3Dx', {}).connectionString).toBe(
      'postgres://u:p@h/db',
    );
  });
});
