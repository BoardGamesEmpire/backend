import type { DataGateway } from '@bge/database';
import { createHash } from 'node:crypto';

type ConfigOptions = Pick<DataGateway, 'connectionUrl' | 'connectionPort' | 'authType'> &
  Partial<Pick<DataGateway, 'authParameters'>>;

/**
 * Deterministic digest (SHA-256, hex) of the fields that affect gateway client
 * behavior. Used by the registry to detect when a config update actually
 * requires reconnecting, and by config-event publishers to populate the hash
 * field on the published payload.
 *
 * A digest, never the fields themselves: they include the credentials in
 * `authParameters`, and the hash goes to a Redis channel (#1963). It has no
 * key, so whoever reads it can test guesses of a weak credential: keep it out
 * of log lines. The fields are hashed as a JSON array, so where one ends and
 * the next begins is part of what is hashed.
 *
 * A plugin DataGateway's row has none of these fields, and hashes to one
 * value: nothing an admin can change on it calls for a new driver (#1083).
 */
export function hashGatewayConfig(gateway: ConfigOptions): string {
  const fields = [gateway.connectionUrl, gateway.connectionPort, gateway.authType, gateway.authParameters ?? {}];

  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
