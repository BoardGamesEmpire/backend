import type { PrismaClient } from '@bge/database';
import { PluginSecretService } from '@bge/plugin';
import { EncryptionService } from '@bge/services';
import { COORDINATOR_DATA_ENCRYPTION_KEY } from './e2e-env';

/**
 * Writes the Server unit's secrets as a server admin's settings write does,
 * through the plugin secret store, encrypted under the key the coordinator
 * runs with. A value sets a secret and `null` clears it (#581).
 */
export async function writeServerSecrets(
  db: PrismaClient,
  pluginId: string,
  changes: Readonly<Record<string, string | null>>,
): Promise<void> {
  const encryption = new EncryptionService({
    get: () => COORDINATOR_DATA_ENCRYPTION_KEY,
  } as unknown as ConstructorParameters<typeof EncryptionService>[0]);

  await db.$transaction((tx) =>
    new PluginSecretService(encryption).write(tx, { changes, pluginId, unit: { scopeType: 'Server' } }),
  );
}
