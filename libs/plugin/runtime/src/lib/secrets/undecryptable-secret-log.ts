import type { PluginUnitCoordinates } from '@bge/database';
import { scopeCoordinatesOfUnit } from '@bge/database';

/** A set plugin secret that no longer decrypts: its name and when it was set, never its value. */
export interface UndecryptableSecret {
  readonly name: string;
  readonly updatedAt: Date;
}

/** Logs each named secret that no longer decrypts, once (see {@link createUndecryptableSecretLog}). */
export type UndecryptableSecretLog = (
  slug: string,
  unit: PluginUnitCoordinates,
  secrets: readonly UndecryptableSecret[],
) => void;

/**
 * Logs each plugin secret that no longer decrypts once per name and the time
 * it was set (#581). The server's `DATA_ENCRYPTION_KEY` changing is the usual
 * cause, and the secret stays undecryptable until someone enters it again.
 * The callers reveal on every reload, every interval and every plugin call,
 * so a log line each time would bury the one the operator needs.
 *
 * Entering the secret again gives it a new time, so a secret that still
 * fails after that is logged again. The line names the plugin, the consent
 * unit (a household or user id, never secret, which tells the operator who
 * must enter it again: a server admin, the household, or the user) and the
 * secret's name, and never its value or ciphertext.
 *
 * Each call passes every secret of the unit that failed in that reveal, so
 * a secret it leaves out decrypts again or is no longer declared: it is
 * forgotten, and logged anew should it fail again. A call that names none
 * forgets the unit. What is held is therefore the secrets failing at each
 * unit's last reveal, not every secret that ever failed.
 */
export function createUndecryptableSecretLog(error: (line: string) => void): UndecryptableSecretLog {
  /** Per plugin and unit: each failing secret's name, and the time it was set when it was logged. */
  const logged = new Map<string, ReadonlyMap<string, number>>();

  return (slug, unit, secrets) => {
    const { scopeType, scopeId } = scopeCoordinatesOfUnit(unit);
    const unitKey = JSON.stringify([slug, scopeType, scopeId]);
    const before = logged.get(unitKey);
    const now = new Map<string, number>();

    for (const { name, updatedAt } of secrets) {
      now.set(name, updatedAt.getTime());
      if (before?.get(name) === updatedAt.getTime()) {
        continue;
      }

      const unitName = scopeType === 'Server' ? 'the Server unit' : `the ${scopeType} unit '${scopeId}'`;
      error(
        `Plugin '${slug}' secret '${name}' for ${unitName} no longer decrypts, ` +
          'so it is withheld from the plugin until it is entered again; logged once',
      );
    }

    if (now.size === 0) {
      logged.delete(unitKey);
    } else {
      logged.set(unitKey, now);
    }
  };
}
