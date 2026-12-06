import type { Logger } from '@nestjs/common';
import type { PluginSecretTimestamps } from '../events/plugin.events';
import type { PluginSecretStatus } from './plugin-secret.service';

/**
 * The plugin secrets a settings write sends, once `PluginSecretService.validateChanges`
 * has passed them (#581): a string sets a secret, `null` clears it, and a
 * name left out is unchanged.
 */
export type PluginSecretChanges = Readonly<Record<string, string | null>>;

/**
 * The secrets a settings write sends, as the changes
 * `PluginSecretService.write` takes, or `null` when it sends none: the map
 * left out, or empty (#581).
 *
 * The server and household settings PATCHes and the household switch-on
 * validate the map first, collecting its issues with the document's, so every
 * value reaching here is a string or `null`. One that is not is a caller's
 * bug, thrown as a TypeError that names the secret and never prints the
 * value.
 */
export function sentSecretChanges(sent: Readonly<Record<string, unknown>> | undefined): PluginSecretChanges | null {
  if (sent === undefined) {
    return null;
  }

  const changes: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(sent)) {
    if (value !== null && typeof value !== 'string') {
      throw new TypeError(`Plugin secret '${name}' reached the write as a ${typeof value}, which validation refuses`);
    }

    changes[name] = value;
  }

  return Object.keys(changes).length === 0 ? null : changes;
}

/**
 * The names of the secrets a unit holds once `changes` are written over the
 * names it holds now (#581): a sent value sets its name, `null` clears it.
 * A switch-on's gate judges these, so one that brings the missing required
 * secret is admitted and one that clears a required secret is refused, before
 * anything is written.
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

/**
 * The secrets a status names as set, each with its ISO `updatedAt`: the
 * shape a settings event carries (#581). A write that answers the status
 * derives its event's after-snapshot from the same read rather than reading
 * the secrets twice.
 */
export function secretTimestampsOf(status: readonly PluginSecretStatus[]): PluginSecretTimestamps {
  const stamps: Record<string, string> = {};
  for (const { name, updatedAt } of status) {
    if (updatedAt !== null) {
      stamps[name] = updatedAt.toISOString();
    }
  }

  return stamps;
}

/**
 * A secret status read that runs after a write has committed and announced
 * itself (#581): the server switch, an update approval or rejection, and a
 * unit's switch-off. The write stands whatever the read does, so a read
 * that fails, the stored manifest failing re-validation included, is logged
 * by the plugin's slug and answered as null, and the response lists no
 * status rather than answering 500 for a change that was made.
 */
export async function secretStatusAfterCommit(
  logger: Logger,
  slug: string,
  read: () => Promise<readonly PluginSecretStatus[]>,
): Promise<readonly PluginSecretStatus[] | null> {
  try {
    return await read();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logger.error(
      `Plugin '${slug}': the secret status could not be read after the write committed, so the response lists none: ${detail}`,
      error instanceof Error ? error.stack : undefined,
    );

    return null;
  }
}
