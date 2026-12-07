import type { PluginSecretChanges } from './plugin-secret.service';
import { assertSecretValueSent } from './plugin-secret.service';

/**
 * The secrets a settings write sends, as the changes
 * `PluginSecretService.applyChanges` takes, or `null` when it sends none: the
 * map left out, or empty (#581).
 *
 * The server, household and user settings PATCHes and the household and
 * user switch-ons validate the map first, collecting its issues with the
 * document's, so every value reaching here is a string or `null`. One that
 * is not is a caller's bug, thrown as a TypeError that names the secret and
 * never prints the value.
 */
export function sentSecretChanges(sent: Readonly<Record<string, unknown>> | undefined): PluginSecretChanges | null {
  if (sent === undefined) {
    return null;
  }

  const changes: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(sent)) {
    assertSecretValueSent(name, value);
    changes[name] = value;
  }

  return Object.keys(changes).length === 0 ? null : changes;
}

/**
 * The names of the secrets a unit holds once `changes` are written over the
 * names it holds now (#581): a sent value sets its name, `null` clears it.
 * A switch-on's gate judges these, so one that brings the missing required
 * secret is admitted before anything is written. A clear of a required
 * secret never reaches the gate: `validateChanges` refuses it first.
 */
export function secretNamesAfter(held: ReadonlySet<string>, changes: PluginSecretChanges | null): ReadonlySet<string> {
  if (changes === null) {
    return held;
  }

  const names = new Set(held);
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) {
      names.delete(name);
    } else {
      names.add(name);
    }
  }

  return names;
}
