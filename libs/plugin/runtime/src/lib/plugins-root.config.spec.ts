import Joi from 'joi';
import {
  PLUGIN_PROCESS_MAX_OLD_SPACE_MB_DEFAULT,
  pluginsConfig,
  pluginsConfigValidationSchema,
} from './plugins-root.config';

interface PluginsEnvironment {
  PLUGIN_PROCESS_MAX_OLD_SPACE_MB?: number | string;
  PLUGINS_ROOT?: string;
}

const schema = Joi.object<PluginsEnvironment>(pluginsConfigValidationSchema);

describe('pluginsConfigValidationSchema', () => {
  it("declares one plugin root (#696) and the memory cap of a plugin's separate process (#197)", () => {
    // No plugin ships inside the server, so the root plugins are installed
    // into is the only plugin directory there is. The memory cap is the one
    // setting the separate process has: its other bounds are constants.
    expect(Object.keys(pluginsConfigValidationSchema)).toEqual(['PLUGINS_ROOT', 'PLUGIN_PROCESS_MAX_OLD_SPACE_MB']);
  });

  describe('optionality', () => {
    it('accepts a config with no plugin root set (#259)', () => {
      const { error } = schema.validate({});

      expect(error).toBeUndefined();
    });

    it('accepts PLUGINS_ROOT set to a path (#259)', () => {
      const { error } = schema.validate({ PLUGINS_ROOT: '/var/lib/bge/plugins' });

      expect(error).toBeUndefined();
    });
  });

  describe('empty placeholder', () => {
    // `.env.example` ships `PLUGINS_ROOT=` empty: that is the documented way to
    // opt into the code defaults. `@bge/env` is created with
    // `allowEmptyString: false` and substitutes `defaultValue`, but only if
    // validation lets the empty value reach it — a bare `Joi.string()` here
    // rejects `''` and kills boot instead.
    it('accepts PLUGINS_ROOT as an empty string, exactly as .env.example ships it (#259)', () => {
      const { error } = schema.validate({ PLUGINS_ROOT: '' });

      expect(error).toBeUndefined();
    });

    it('passes the empty value through untouched rather than defaulting it here', () => {
      const { error, value } = schema.validate({ PLUGINS_ROOT: '' });

      expect(error).toBeUndefined();
      // Defaulting is @bge/env's job, not Joi's; asserting the passthrough keeps
      // the two layers from both trying to own it.
      expect(value.PLUGINS_ROOT).toBe('');
    });
  });

  describe('rejections', () => {
    it('rejects a non-string PLUGINS_ROOT (#259)', () => {
      const { error } = schema.validate({ PLUGINS_ROOT: 42 });

      expect(error).toBeDefined();
    });
  });

  // Machines differ in memory, so this one bound is a setting (#197).
  describe("the memory cap of a plugin's separate process (#197)", () => {
    it('defaults to 256 MiB when unset', () => {
      const { error, value } = schema.validate({});

      expect(error).toBeUndefined();
      expect(value.PLUGIN_PROCESS_MAX_OLD_SPACE_MB).toBe(256);
      expect(PLUGIN_PROCESS_MAX_OLD_SPACE_MB_DEFAULT).toBe(256);
    });

    // `@bge/env` reads an empty variable as unset, so validation does too.
    it('defaults when set empty, as when unset', () => {
      const { error, value } = schema.validate({ PLUGIN_PROCESS_MAX_OLD_SPACE_MB: '' });

      expect(error).toBeUndefined();
      expect(value.PLUGIN_PROCESS_MAX_OLD_SPACE_MB).toBe(256);
    });

    it('reads the number an environment variable holds as text', () => {
      const { error, value } = schema.validate({ PLUGIN_PROCESS_MAX_OLD_SPACE_MB: '512' });

      expect(error).toBeUndefined();
      expect(value.PLUGIN_PROCESS_MAX_OLD_SPACE_MB).toBe(512);
    });

    it('accepts 64, the least a plugin can start in', () => {
      expect(schema.validate({ PLUGIN_PROCESS_MAX_OLD_SPACE_MB: '64' }).error).toBeUndefined();
    });

    it.each(['63', '0', '-256', '128.5', '256MB', 'unlimited'])('rejects %s', (value) => {
      expect(schema.validate({ PLUGIN_PROCESS_MAX_OLD_SPACE_MB: value }).error).toBeDefined();
    });
  });
});

// The api installs plugins under this root and the coordinator loads the
// data-gateway plugins from it, so both read it from this one config (#1083).
describe('pluginsConfig', () => {
  const original = process.env;

  beforeEach(() => {
    process.env = { ...original };
    delete process.env['PLUGINS_ROOT'];
  });

  afterEach(() => {
    process.env = original;
  });

  it.each([
    ['production', '/var/lib/bge/plugins'],
    ['development', './data/plugins'],
  ])('defaults, under NODE_ENV %s, to %s (#1083)', (nodeEnv, root) => {
    process.env['NODE_ENV'] = nodeEnv;

    expect(pluginsConfig().pluginsRoot).toBe(root);
  });

  it('is read from PLUGINS_ROOT (#1083)', () => {
    process.env['PLUGINS_ROOT'] = '/srv/bge/plugins';

    expect(pluginsConfig().pluginsRoot).toBe('/srv/bge/plugins');
  });

  // `.env.example` ships it empty, and `@bge/env` reads an empty variable as
  // unset, so the schema lets it through and the config defaults it.
  it('is defaulted when set empty, as when unset (#1083)', () => {
    Object.assign(process.env, { PLUGINS_ROOT: '', NODE_ENV: 'production' });

    expect(pluginsConfig().pluginsRoot).toBe('/var/lib/bge/plugins');
  });

  describe("the memory cap of a plugin's separate process (#197)", () => {
    beforeEach(() => {
      delete process.env['PLUGIN_PROCESS_MAX_OLD_SPACE_MB'];
    });

    it.each(['production', 'development'])('defaults, under NODE_ENV %s, to 256 MiB', (nodeEnv) => {
      process.env['NODE_ENV'] = nodeEnv;

      expect(pluginsConfig().processMaxOldSpaceMb).toBe(256);
    });

    it('is read from PLUGIN_PROCESS_MAX_OLD_SPACE_MB, as a number', () => {
      process.env['PLUGIN_PROCESS_MAX_OLD_SPACE_MB'] = '512';

      expect(pluginsConfig().processMaxOldSpaceMb).toBe(512);
    });

    it('is defaulted when set empty, as when unset', () => {
      process.env['PLUGIN_PROCESS_MAX_OLD_SPACE_MB'] = '';

      expect(pluginsConfig().processMaxOldSpaceMb).toBe(256);
    });
  });
});
