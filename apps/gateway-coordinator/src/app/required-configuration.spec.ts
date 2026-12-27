import { describeRequiredConfiguration } from '@bge/testing';
import { configModuleOptions } from './configuration';

// What docs/DEPLOYMENT.md says the coordinator needs, beyond the database,
// which the bootstrap validates: the api's DATA_ENCRYPTION_KEY, since the
// plugin runtime it hosts decrypts plugin secrets (#581). Its plugins root,
// PLUGINS_ROOT, defaults as the api's does (#1083); any path passes
// validation, so it has no malformed value here.
describeRequiredConfiguration('coordinator', {
  options: configModuleOptions,
  rootModule: async () => (await import('./app.module.js')).AppModule,
  required: {
    production: ['DATA_ENCRYPTION_KEY'],
    staging: ['DATA_ENCRYPTION_KEY'],
  },
  malformed: { REDIS_PORT: 'not a port', REDIS_BULLMQ_PORT: 'not a port', REDIS_WEBSOCKET_PORT: 'not a port' },
});
