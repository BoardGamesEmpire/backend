import { isPlainJsonObject } from '@boardgamesempire/plugin-manifest';
import type { PluginSecretStatus } from '../secrets/plugin-secret.service';

/**
 * One consent unit's settings as a read answers them (#581): the stored
 * document, and each plugin secret the active manifest declares for the
 * unit's kind, set or not. A secret's value is never part of it.
 */
export interface PluginSettingsRead {
  readonly config: Record<string, unknown>;
  readonly secrets: readonly PluginSecretStatus[];
}

/**
 * A stored settings document as a read shows it. Every writer stores an
 * object, so anything else (a JSON `null` or an array put there by hand) is
 * read as an empty document rather than served as a shape the API's response
 * does not describe.
 */
export function settingsDocumentOf(stored: unknown): Record<string, unknown> {
  return isPlainJsonObject(stored) ? stored : {};
}
