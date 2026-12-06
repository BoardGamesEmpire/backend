import type { Logger } from '@nestjs/common';
import type { PluginSecretStatus } from './plugin-secret.service';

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
