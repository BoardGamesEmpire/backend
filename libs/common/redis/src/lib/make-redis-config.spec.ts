import Joi from 'joi';
import { makeRedisConfig, REDIS_PURPOSES } from './make-redis-config';

describe('makeRedisConfig', () => {
  it.each(Object.entries(REDIS_PURPOSES))(
    'describes every %s variable, and flags its secrets (#2092)',
    (envPrefix, purpose) => {
      const { validationSchema } = makeRedisConfig({
        namespace: 'n',
        envPrefix: envPrefix as keyof typeof REDIS_PURPOSES,
      });
      const { keys } = Joi.object(validationSchema).describe();

      for (const key of Object.values<Joi.Description>(keys)) {
        expect(key).toMatchObject({
          flags: { description: expect.stringContaining(purpose) },
          metas: [{ group: 'redis' }],
        });
      }

      const secrets = Object.keys(keys).filter((name) => keys[name].metas[0].secret);
      expect(secrets).toEqual([`${envPrefix}PASSWORD`, `${envPrefix}TLS_KEY`]);
    },
  );
});
