import { databaseConfig, databaseConfigValidationSchema, DatabaseModule } from '@bge/database';
import { env } from '@bge/env';
import type { BgeRedisConnectionConfig } from '@bge/redis';
import { createRedisClient, RedisKeyFlush } from '@bge/redis';
import type { DynamicModule, Provider } from '@nestjs/common';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import Joi from 'joi';
import type { BootstrapModuleOptions } from './bootstrap-options';
import { BOOTSTRAP_OPTIONS, CACHE_FLUSH } from './bootstrap-options';
import { BootstrapService } from './bootstrap.service';

/**
 * The standalone context bootstrap runs in, before the application
 * module exists (#236). Deliberately small: configuration for the database
 * URL, the database, and the service; with a cache (the api), the same Redis
 * connection config its `CacheModule` will use and the flush over a client of
 * its own. It reads the same `.env` the application reads outside production,
 * so a developer's own database is the one that gets migrated: through
 * `DATABASE_MIGRATION_URL` when it is set, and `DATABASE_URL` otherwise.
 */
@Module({})
export class BootstrapModule {
  static forRoot(options: BootstrapModuleOptions): DynamicModule {
    const { cache } = options;
    const cacheProviders: Provider[] = cache
      ? [
          {
            provide: CACHE_FLUSH,
            inject: [cache.redis.config.KEY],
            useFactory: (connection: BgeRedisConnectionConfig) => {
              // Lazy, so a boot whose reconcile writes nothing never connects
              // and Redis being down can fail only the flush. Its failure
              // surfaces through the flush's rejection; without a listener
              // iovalkey would print every reconnect attempt on its own.
              const client = createRedisClient(connection, {
                lazyConnect: true,
                maxRetriesPerRequest: 3,
                connectionName: `bge-bootstrap:${options.applicationName}`,
              });
              client.on('error', () => undefined);
              return new RedisKeyFlush(client, cache.flushPatterns);
            },
          },
        ]
      : [];

    return {
      module: BootstrapModule,
      imports: [
        ConfigModule.forRoot({
          load: [databaseConfig, ...(cache ? [cache.redis.config] : [])],
          envFilePath: env.isProduction ? undefined : '.env',
          cache: true,
          isGlobal: true,
          expandVariables: true,
          validationSchema: Joi.object({ ...databaseConfigValidationSchema, ...cache?.redis.validationSchema }),
          // Names every invalid variable in one message.
          validationOptions: { libraryOptions: { abortEarly: false, allowUnknown: true } },
        }),
        DatabaseModule,
      ],
      providers: [{ provide: BOOTSTRAP_OPTIONS, useValue: options }, ...cacheProviders, BootstrapService],
      exports: [BootstrapService],
    };
  }
}
