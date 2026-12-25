import type { PrismaClient } from '@bge/database';
import { PluginCategory, PluginScope } from '@bge/database';
import type { PluginManifestOverrides } from '@boardgamesempire/plugin-manifest';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { artifactManifest, freshPluginSlug } from '../plugin/plugin-artifact-fixtures';
import { pluginRowData } from '../plugin/plugin-row-fixtures';

/**
 * An analytics-sink plugin placed in a plugins root by hand, for an api that
 * loads it as it boots (#49). Its sink records what it is given, and who the
 * server says it is acting for, in a file beside its own code.
 */

/** What the sink logs, followed by the first event's id, each time it is handed a batch. */
export const SINK_LOG_MARKER = 'e2e analytics sink took a batch';

const RECEIVED_FILE = 'received.jsonl';

export interface Delivery {
  /** `context.actor.current()` as the sink saw it while taking the batch. */
  readonly actor: unknown;

  readonly batch: { readonly deviceId: string };

  /** What the sink's `send` resolved to; absent for a sink given none. */
  readonly outcome?: unknown;
}

export interface AnalyticsSinkFixture {
  /**
   * Writes the plugin row and a ready `api` load record. The sweep between
   * tests truncates both, and the running api puts its record back only at its
   * next heartbeat.
   */
  arrange(prisma: PrismaClient): Promise<void>;

  /** What the sink was handed for this device, oldest first. */
  deliveriesFor(deviceId: string): Promise<Delivery[]>;

  readonly displayName: string;
  readonly pluginId: string;

  /** The privacy policy address the sink's factory gives; null for the operator's own. */
  readonly recipientPrivacyPolicyUrl: string | null;

  readonly slug: string;
}

export interface AnalyticsSinkOptions {
  readonly displayName: string;

  /** Written over the fixture's own manifest, whose one host is fixed. */
  readonly manifest?: PluginManifestOverrides;

  readonly recipientPrivacyPolicyUrl: string | null;

  /**
   * The source of an async function of the plugin's context and the batch,
   * which the sink runs on each batch before it records it (#1293). Left out,
   * the sink sends nothing.
   */
  readonly send?: string;
}

export async function placeAnalyticsSink(
  pluginsRoot: string,
  options: AnalyticsSinkOptions,
): Promise<AnalyticsSinkFixture> {
  const { displayName, recipientPrivacyPolicyUrl, send } = options;
  const slug = freshPluginSlug('analytics');
  const pluginId = randomUUID();
  const installedAt = new Date();
  const sha256 = randomBytes(32).toString('hex');
  const manifest = artifactManifest(slug, {
    category: 'analytics-sink',
    displayName: { en: displayName },
    network: { outboundDomains: [`${slug}.test`] },
    ...options.manifest,
  });
  const directory = path.join(pluginsRoot, slug, sha256);

  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(
    path.join(directory, 'package.json'),
    JSON.stringify({ name: slug, version: manifest.version, main: 'index.js' }),
  );
  await writeFile(path.join(directory, 'index.js'), sinkSource(recipientPrivacyPolicyUrl, send));

  return {
    displayName,
    pluginId,
    recipientPrivacyPolicyUrl,
    slug,

    async arrange(prisma) {
      await prisma.plugin.create({
        data: pluginRowData({
          id: pluginId,
          slug,
          version: manifest.version,
          category: PluginCategory.AnalyticsSink,
          scope: PluginScope.Server,
          manifestJson: manifest as never,
          enabled: true,
          installedAt,
          installedSha256: sha256,
        }),
      });
      await prisma.pluginProcessLoad.create({
        data: { processId: randomUUID(), processRole: 'api', slug, sha256, installedAt, ready: true },
      });
    },

    async deliveriesFor(deviceId) {
      const text = await readFile(path.join(directory, RECEIVED_FILE), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          return '';
        }

        throw error;
      });

      return text
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Delivery)
        .filter((delivery) => delivery.batch.deviceId === deviceId);
    },
  };
}

/** The plugin's `index.js`: CommonJS, a factory returning the sink. */
function sinkSource(recipientPrivacyPolicyUrl: string | null, send = 'async () => undefined'): string {
  return `const fs = require('node:fs');
const path = require('node:path');

const send = ${send};

module.exports = (context) => ({
  recipientPrivacyPolicyUrl: ${JSON.stringify(recipientPrivacyPolicyUrl)},
  async deliver(batch) {
    context.logger.info(${JSON.stringify(SINK_LOG_MARKER)} + ' ' + batch.events[0].id);
    const outcome = await send(context, batch);
    fs.appendFileSync(
      path.join(__dirname, ${JSON.stringify(RECEIVED_FILE)}),
      JSON.stringify({ actor: context.actor.current(), batch, outcome }) + '\\n',
    );
  },
});
`;
}
