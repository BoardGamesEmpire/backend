import { getActorSnapshotFromCls } from '@bge/actor-context';
import { env } from '@bge/env';
import { bootstrapObservability } from '@bge/otel';
import { BGE_VERSION } from '@bge/version';

const { otel, baseLogger } = bootstrapObservability({
  serviceName: 'bge-gateway-worker',
  serviceVersion: BGE_VERSION,
  environment: env.provide('NODE_ENV', { defaultValue: 'development' }),
  actorContextProvider: getActorSnapshotFromCls,
});

const bootstrapLogger = baseLogger.child({ component: 'bootstrap' });

export { baseLogger, bootstrapLogger, otel };
