import Joi from 'joi';
import igdbConfig, { igdbConfigValidationSchema } from './igdb.config';

describe('igdbConfigValidationSchema — IGDB_TOKEN_URL', () => {
  const schema = Joi.object(igdbConfigValidationSchema);
  const validate = (value: string) =>
    schema.validate(
      { IGDB_CLIENT_ID: 'test-client-id', IGDB_CLIENT_SECRET: 'test-secret', IGDB_TOKEN_URL: value },
      { allowUnknown: true },
    );

  it.each([
    'https://id.twitch.tv/oauth2/token',
    'http://127.0.0.1:4010/oauth2/token',
    'http://localhost:4010/oauth2/token',
    'http://[::1]:4010/oauth2/token',
  ])('accepts %p', (value) => {
    expect(validate(value).error).toBeUndefined();
  });

  it.each(['id.twitch.tv/oauth2/token', 'ftp://id.twitch.tv/oauth2/token', ''])('rejects %p', (value) => {
    expect(validate(value).error?.message).toMatch(/IGDB_TOKEN_URL/);
  });

  // The client secret travels in the token request's query string.
  it.each(['http://id.twitch.tv/oauth2/token', 'http://token-stub:4010/oauth2/token'])(
    'rejects plain http to %p, which is not this machine',
    (value) => {
      expect(validate(value).error?.message).toMatch(/IGDB_TOKEN_URL.*https/);
    },
  );
});

describe('igdb config — token URL', () => {
  const credentials = { IGDB_CLIENT_ID: 'test-client-id', IGDB_CLIENT_SECRET: 'test-secret' };
  const original = Object.fromEntries(
    ['IGDB_TOKEN_URL', ...Object.keys(credentials)].map((key) => [key, process.env[key]]),
  );

  // The credentials have no default in any environment.
  beforeEach(() => {
    Object.assign(process.env, credentials);
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("defaults to Twitch's endpoint", () => {
    delete process.env['IGDB_TOKEN_URL'];

    expect(igdbConfig().tokenUrl).toBe('https://id.twitch.tv/oauth2/token');
  });

  it('reads IGDB_TOKEN_URL when it is set', () => {
    process.env['IGDB_TOKEN_URL'] = 'http://127.0.0.1:4010/oauth2/token';

    expect(igdbConfig().tokenUrl).toBe('http://127.0.0.1:4010/oauth2/token');
  });
});

// One FetchGames call asks IGDB for this many games in a single query, and IGDB
// answers at most 500 rows to a query (#928).
describe('igdbConfigValidationSchema — IGDB_FETCH_GAMES_MAX_IDS', () => {
  const schema = Joi.object(igdbConfigValidationSchema);
  const validate = (value: string | number | undefined) =>
    schema.validate(
      { IGDB_CLIENT_ID: 'test-client-id', IGDB_CLIENT_SECRET: 'test-secret', IGDB_FETCH_GAMES_MAX_IDS: value },
      { allowUnknown: true },
    );

  // `5e1` is 50 to the schema, and to the config's Number.
  it.each(['1', '50', '500', 25, '5e1'])('accepts %p', (value) => {
    expect(validate(value).error).toBeUndefined();
  });

  it('accepts it unset, or empty as Compose passes it', () => {
    expect(validate(undefined).error).toBeUndefined();
    expect(validate('').error).toBeUndefined();
  });

  it.each(['0', '501', '-1', '1.5', 'x'])('rejects %p', (value) => {
    expect(validate(value).error?.message).toMatch(/IGDB_FETCH_GAMES_MAX_IDS/);
  });
});

describe('igdb config — fetch games limit', () => {
  const credentials = { IGDB_CLIENT_ID: 'test-client-id', IGDB_CLIENT_SECRET: 'test-secret' };
  const original = Object.fromEntries(
    ['IGDB_FETCH_GAMES_MAX_IDS', ...Object.keys(credentials)].map((key) => [key, process.env[key]]),
  );

  beforeEach(() => {
    Object.assign(process.env, credentials);
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('defaults to 50', () => {
    delete process.env['IGDB_FETCH_GAMES_MAX_IDS'];

    expect(igdbConfig().fetchGamesMaxIds).toBe(50);
  });

  it('defaults to 50 when it is empty', () => {
    process.env['IGDB_FETCH_GAMES_MAX_IDS'] = '';

    expect(igdbConfig().fetchGamesMaxIds).toBe(50);
  });

  it('reads IGDB_FETCH_GAMES_MAX_IDS as a number when it is set', () => {
    process.env['IGDB_FETCH_GAMES_MAX_IDS'] = '120';

    expect(igdbConfig().fetchGamesMaxIds).toBe(120);
  });
});
