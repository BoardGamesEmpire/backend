import type { Plugin, PluginProcessLoad, Prisma, PrismaClient } from '@bge/database';
import { PluginCategory, PluginScope, RiskLevel, roleLoading } from '@bge/database';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { randomUUID } from 'node:crypto';
import type { Check } from './manifest-checks';
import { INVENTORY_STAGING_ID, pluginRowData, stagedUpdateColumns } from './plugin-row-fixtures';

/** Re-exported: the staging id (#357) on every update `arrangeInventoryPlugin` stages; approve and reject must send it. */
export { INVENTORY_STAGING_ID };

export interface InventoryPluginOptions {
  /** Requested permissions the plugin manifest asks for beside its own required server-scope `manage:digest`. */
  readonly checks?: readonly Check[];

  /**
   * The plugin manifest's scope, config section and features. A household
   * unit's dormancy is worked out from the first two, not from the row's
   * `scope` column (#1151), so a test that reads a household unit's state
   * sets them here. The row's `scope` follows the plugin manifest's unless
   * `row` names one. `features` replaces the fixture's one feature,
   * `weekly-digest`, for a test that binds checks to more (#67).
   */
  readonly manifest?: {
    readonly config?: PluginManifest['config'];
    readonly features?: PluginManifest['features'];
    readonly scope?: PluginManifest['scope'];
  };

  /** Columns written over the installed defaults: `uninstalledAt`, `scope`, and so on. */
  readonly row?: Record<string, unknown>;

  /**
   * The slug the plugin manifest and the row both carry. Left out, a fresh one. A
   * suite names one only to test a route against a particular slug (#67).
   */
  readonly slug?: string;

  /** Stages an update to this version: the same manifest, pending approval. */
  readonly stagedVersion?: string;
}

/**
 * An installed plugin with a valid plugin manifest, for the suites that send
 * the plugin routes real requests, which validate it.
 *
 * A distinct slug per plugin, because the list reads ENUMERATE: a suite-wide
 * fixture slug would let one test's rows appear in another's page. Tests
 * therefore assert against their own slug rather than on page contents.
 */
export const arrangeInventoryPlugin = async (
  prisma: PrismaClient,
  options: InventoryPluginOptions = {},
): Promise<Plugin> => {
  const slug = options.slug ?? `inv-${randomUUID().slice(0, 8)}`;
  const manifest = buildPluginManifest({
    slug,
    bgeCompat: '>=0.0.0',
    displayName: { en: 'Inventory Fixture', de: 'Bestandsvorrichtung' },
    description: { en: 'Fixture for the inventory reads.' },
    events: { emits: [`plugin.${slug}.digest-sent`], subscribes: ['feedback.created'] },
    jobs: { queues: [`plugin.${slug}.digest`] },
    storage: { ownTables: [`plugin_${slug.replace(/-/g, '_')}_digests`] },
    permissions: {
      declares: ['manage:digest'],
      checks: [
        {
          slug: 'manage:digest',
          required: true,
          reason: { en: 'Stores and manages the digest configuration it owns.' },
          consentScope: 'server',
          feature: 'weekly-digest',
        },
        ...(options.checks ?? []),
      ],
    },
    ...options.manifest,
  });

  const staged =
    options.stagedVersion === undefined
      ? {}
      : stagedUpdateColumns({ manifest: { ...manifest, version: options.stagedVersion } });

  const plugin = await prisma.plugin.create({
    data: pluginRowData({
      slug,
      version: manifest.version,
      category: PluginCategory.FeedbackSink,
      scope: manifest.scope === 'server' ? PluginScope.Server : PluginScope.Household,
      manifestJson: manifest as never,
      enabled: true,
      installedFromUrl: 'https://registry.test/fixture.tgz',
      ...staged,
      ...options.row,
    }),
  });
  await prisma.pluginPermission.create({
    data: { pluginId: plugin.id, slug: `plugin|${slug}|manage:digest`, riskLevel: RiskLevel.Low },
  });

  return plugin;
};

/**
 * A plugin load record saying a process has loaded `plugin`'s install: ready,
 * with a fresh heartbeat, in the process role that loads its category (#1325).
 * No process of that name runs, so the suite that arranges one removes it.
 */
export const arrangePluginLoad = (
  prisma: PrismaClient,
  plugin: Plugin,
  overrides: Partial<Prisma.PluginProcessLoadUncheckedCreateInput> = {},
): Promise<PluginProcessLoad> =>
  prisma.pluginProcessLoad.create({
    data: {
      processId: `process-${randomUUID()}`,
      processRole: roleLoading(plugin.category),
      slug: plugin.slug,
      sha256: plugin.installedSha256,
      installedAt: plugin.installedAt,
      ready: true,
      heartbeatAt: new Date(),
      ...overrides,
    },
  });
