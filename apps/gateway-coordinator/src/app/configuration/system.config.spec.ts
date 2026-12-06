import { missingVariables } from '@bge/testing';
import Joi from 'joi';
import systemConfig, { systemConfigValidationSchema } from './system.config';

const schema = Joi.object<{ DATA_ENCRYPTION_KEY?: string }>(systemConfigValidationSchema);

// The coordinator decrypts plugin secrets with the api's key (#581), so it
// validates the key as the api and the worker do.
describe("the coordinator's system config validation (#581)", () => {
  // Validation runs before `defaultsFor` can supply the key, so a schema that
  // rejected its absence would make that default unreachable.
  it('accepts a config with no encryption key, leaving it to the environment defaults', () => {
    expect(schema.validate({}).error).toBeUndefined();
  });

  it('accepts a key of at least ten characters', () => {
    expect(schema.validate({ DATA_ENCRYPTION_KEY: 'test-secret' }).error).toBeUndefined();
  });

  it('rejects a key that is set but short', () => {
    expect(schema.validate({ DATA_ENCRYPTION_KEY: 'short' }).error?.message).toMatch(/DATA_ENCRYPTION_KEY/);
  });

  it('accepts an empty key, for the config to read as unset', () => {
    expect(schema.validate({ DATA_ENCRYPTION_KEY: '' }).error).toBeUndefined();
  });
});

describe("the coordinator's system config (#581)", () => {
  it.each(['development', 'test'])('resolves under NODE_ENV=%s with nothing set', (environment) => {
    expect(missingVariables(systemConfig, { NODE_ENV: environment })).toEqual([]);
  });

  // The api and the worker require it in the same environments.
  it.each(['staging', 'production'])('requires DATA_ENCRYPTION_KEY under NODE_ENV=%s', (environment) => {
    expect(missingVariables(systemConfig, { NODE_ENV: environment })).toEqual(['DATA_ENCRYPTION_KEY']);
  });
});
