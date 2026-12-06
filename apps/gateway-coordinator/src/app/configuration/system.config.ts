import { env } from '@bge/env';
import { registerAs } from '@nestjs/config';
import Joi from 'joi';

export interface SystemConfig {
  encryption_key: string;
}

/**
 * The coordinator loads the data-gateway plugins, and the plugin runtime it
 * hosts decrypts their secrets with `EncryptionService`, which reads
 * `system.encryption_key` (#581). It is the api's key: the coordinator
 * decrypts what the api encrypted. Its defaults are the api's and the
 * worker's, so the three agree in development and test.
 */
export default registerAs('system', () =>
  env.provideMany<SystemConfig>([
    {
      keyTo: 'encryption_key',
      key: 'DATA_ENCRYPTION_KEY',
      defaultsFor: {
        development: 'development-secret',
        test: 'test-secret',
      },
    },
  ]),
);

/**
 * Validated as the api and the worker validate it. Optional here because
 * `defaultsFor` supplies it in development and test, and Joi runs first;
 * production and staging have no default, so `@bge/env` refuses to start
 * without a key there. `min(10)` rejects a key that is set but short, and an
 * empty key is accepted, since `@bge/env` reads it as unset.
 */
export const systemConfigValidationSchema = {
  DATA_ENCRYPTION_KEY: Joi.string().min(10).allow(''),
};
