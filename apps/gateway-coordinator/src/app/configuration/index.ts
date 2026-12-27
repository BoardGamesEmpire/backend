import { env, environments } from '@bge/env';
import { pluginsConfig, pluginsConfigValidationSchema } from '@bge/plugin';
import type { ConfigModuleOptions } from '@nestjs/config';
import Joi from 'joi';
import coordinatorConfig, { coordinatorConfigValidationSchema } from './coordinator.config';
import redisQueueConfig, { redisQueueConfigValidationSchema } from './redis-queue.config';
import redisWebsocketConfig, { redisWebsocketConfigValidationSchema } from './redis-sockets.config';
import redisConfig, { redisConfigValidationSchema } from './redis.config';
import systemConfig, { systemConfigValidationSchema } from './system.config';

export const configuration = {
  coordinator: coordinatorConfig,
  plugins: pluginsConfig,
  redisQueue: redisQueueConfig,
  redis: redisConfig,
  redisWebsocket: redisWebsocketConfig,
  system: systemConfig,
};

export const configurationValidationSchema = Joi.object({
  ...coordinatorConfigValidationSchema,
  ...pluginsConfigValidationSchema,
  ...redisQueueConfigValidationSchema,
  ...redisConfigValidationSchema,
  ...redisWebsocketConfigValidationSchema,
  ...systemConfigValidationSchema,
  // Only the environments `@bge/env` knows: under any other name, no
  // per-environment default applies (#290).
  NODE_ENV: Joi.string().valid(...environments),
});

/** The root module's `ConfigModule.forRoot` options, which `required-configuration.spec.ts` checks too. */
export const configModuleOptions = {
  load: Object.values(configuration),
  cache: true,
  isGlobal: true,
  expandVariables: true,
  validationSchema: configurationValidationSchema,
  validationOptions: {
    // Joi reads its own options from `libraryOptions`.
    libraryOptions: {
      // Names every invalid variable in one message.
      abortEarly: false,
      cache: !env.isProduction,
      debug: !env.isProduction,
      stack: !env.isProduction,
    },
  },
} satisfies ConfigModuleOptions;
