import type { Plugin } from '@bge/database';
import { DatabaseService } from '@bge/database';
import {
  PluginDirectoryResolverService,
  PluginGrantAuthorityService,
  PluginUpdateAuthorityError,
  PluginUpdateForbiddenPermissionError,
  PluginUpdateManifestError,
  PluginUpdatePluginNotFoundError,
  PluginUpdateService,
  PluginUpdateTombstonedError,
  PluginUpdateUnknownCorePermissionError,
} from '@bge/plugin';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import type { ManifestWarning } from '@boardgamesempire/plugin-manifest';
import { Injectable, Logger } from '@nestjs/common';
import type { AdvisoryConfirmation } from '../advisory/advisory-confirmation';
import { PluginArtifactBelongsToAnotherPluginError } from '../artifacts.errors';
import { ReceivedArtifactStep } from '../step/received-artifact.step';
import { PluginArtifactStore } from '../store/plugin-artifact.store';

export interface StagePluginArtifactInput extends AdvisoryConfirmation {
  /** Exact re-entry of every forbidden import static analysis reported on the new version. */
  readonly acknowledgeForbiddenImports?: readonly string[];

  readonly actorId: string;

  /** Extend static analysis into node_modules; its findings only advise. */
  readonly deepScan?: boolean;

  /** The checksum of a received plugin artifact, as its receipt names it, in either case. */
  readonly sha256: string;

  /** The plugin the update is for. */
  readonly slug: string;
}

export interface PluginArtifactStagingResult {
  /** True when the plugin now runs this checksum; false when the update waits for approval. */
  readonly activated: boolean;

  /**
   * The DataGateway name the staged update's move into data-gateway would
   * take, when another row holds it (#1096, #1083); null once activated.
   */
  readonly dataGatewayNameConflict: string | null;

  readonly plugin: Plugin;

  /**
   * Author guidance from validating the new manifest, as the update service
   * found it (#197). A staging that was already done answers the same ones,
   * worked out again from the manifest the plugin's row holds (ADR 0002).
   */
  readonly warnings: readonly ManifestWarning[];
}

/**
 * Stages an update of an installed plugin from a received plugin artifact,
 * named by its checksum (#1096), as `PluginArtifactInstaller` installs one.
 * The artifact's row supplies its link and registry, which the staged update
 * records as provenance. Once the update is staged the plugin's row names the
 * artifact's directory, so the artifact's row has done its job and is
 * deleted.
 *
 * A staging that is already done, as after a double click or a retry after a
 * lost response, answers with the current record and does nothing else: the
 * staged update when the plugin already has one from this checksum, the
 * plugin when it already runs it (ADR-0002). Two stagings at once both find
 * nothing done and both go on; the one that loses answers the same way, from
 * a fresh read of the plugin's row, whether it loses at the staging or finds
 * the artifact's row already deleted.
 *
 * Nothing here opens a transaction or writes the plugin's row: the staging's
 * writes are `PluginUpdateService.stage`'s, and the only other write is the
 * artifact row's deletion.
 */
@Injectable()
export class PluginArtifactStager {
  private readonly logger = new Logger(PluginArtifactStager.name);
  private readonly step: ReceivedArtifactStep;

  constructor(
    store: PluginArtifactStore,
    private readonly updates: PluginUpdateService,
    directories: PluginDirectoryResolverService,
    authority: PluginGrantAuthorityService,
    private readonly db: DatabaseService,
  ) {
    this.step = new ReceivedArtifactStep(store, directories, authority, this.logger);
  }

  stage(input: StagePluginArtifactInput): Promise<PluginArtifactStagingResult> {
    return this.step.run<PluginArtifactStagingResult>({
      actorId: input.actorId,
      requestedSha256: input.sha256,
      advisoryConfirmation: {
        acknowledgeAdvisoryPackages: input.acknowledgeAdvisoryPackages,
        confirmAdvisorySkip: input.confirmAdvisorySkip,
      },
      notServerAdmin: () => new PluginUpdateAuthorityError(input.actorId),
      // A plugin that is missing or uninstalled is refused here, before the
      // artifact's row is touched.
      alreadyDone: async (sha256) => {
        const plugin = await this.db.plugin.findUnique({ where: { slug: input.slug } });
        if (plugin === null) {
          throw new PluginUpdatePluginNotFoundError(input.slug);
        }

        if (plugin.uninstalledAt !== null) {
          throw new PluginUpdateTombstonedError(plugin.slug, plugin.uninstalledAt);
        }

        return this.doneFor(plugin, sha256);
      },
      winner: (sha256) => this.winner(input.slug, sha256),
      // The row stays: it may yet install or update the plugin it is for.
      assertFits: (artifact) => {
        if (artifact.slug !== input.slug) {
          throw new PluginArtifactBelongsToAnotherPluginError(input.slug, artifact.slug, artifact.sha256);
        }
      },
      handOff: async (artifact, directory, advisoryCheck) => {
        const result = await this.updates.stage({
          advisoryCheck,
          directory,
          url: artifact.url ?? undefined,
          registrySlug: artifact.registrySlug ?? undefined,
          initiatorId: input.actorId,
          acknowledgeForbiddenImports: input.acknowledgeForbiddenImports,
          deepScan: input.deepScan,
        });

        return {
          plugin: result.plugin,
          activated: result.activated,
          dataGatewayNameConflict: result.dataGatewayNameConflict,
          warnings: result.warnings,
        };
      },
      // A refused staging leaves its row, so a failed look for a winner is worth a trace.
      describeFailedLook: (err) =>
        `Staging an update of plugin '${input.slug}' was refused, and the look for a staging that won failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      // The staged update names the directory from here, whatever happens next.
      situation: (staged) =>
        staged.activated ? `Plugin '${input.slug}' now runs this artifact` : `Plugin '${input.slug}' has it staged`,
    });
  }

  /**
   * The answer for a staging of this checksum that is already done, from the
   * plugin's row: its staged update, when that is from this checksum, or the
   * plugin, when it runs it. Null when neither holds. The artifact step's
   * assessment reports these two artifacts as `active_version` and
   * `staged_update_waiting`, which for any other artifact are refusals (#1096).
   */
  private async doneFor(plugin: Plugin, sha256: PluginArtifactSha256): Promise<PluginArtifactStagingResult | null> {
    if (plugin.pendingSha256 === sha256) {
      return {
        plugin,
        activated: false,
        dataGatewayNameConflict: await this.stagedNameConflict(plugin),
        warnings: this.repeatedWarnings(plugin, 'pending'),
      };
    }

    if (plugin.installedSha256 === sha256) {
      return {
        plugin,
        activated: true,
        dataGatewayNameConflict: null,
        warnings: this.repeatedWarnings(plugin, 'active'),
      };
    }

    return null;
  }

  /** The same questions, asked of a fresh read of the plugin's row after a staging that may have lost a race. */
  private async winner(slug: string, sha256: PluginArtifactSha256): Promise<PluginArtifactStagingResult | null> {
    const plugin = await this.db.plugin.findUnique({ where: { slug } });

    if (plugin === null || plugin.uninstalledAt !== null) {
      return null;
    }

    return this.doneFor(plugin, sha256);
  }

  /**
   * The warnings the first staging answered, for a repeat of it: worked out
   * again by the update service from the manifest this row holds, staged or
   * active, with the validation staging ran (#197, ADR 0002). A manifest that
   * no longer passes it, as after a BGE upgrade past its range, answers none:
   * the staging is done, and must still answer, as for the DataGateway name.
   */
  private repeatedWarnings(plugin: Plugin, manifest: 'pending' | 'active'): readonly ManifestWarning[] {
    try {
      return this.updates.stagingWarnings(plugin, manifest);
    } catch (err) {
      if (err instanceof PluginUpdateManifestError) {
        return [];
      }

      throw err;
    }
  }

  /**
   * The taken DataGateway name of the staged update in this row, as the
   * staged-update read works it out now. It describes the row already read,
   * never a fresh one, so a staging rejected or replaced since cannot turn a
   * repeat into a refusal or answer with a name for another staging (#1096).
   * When the read refuses over the stored manifests (one cannot be read, or a
   * permission it requests is a core permission retired since the staging or
   * is forbidden), it reports none: the staging is done, and must still
   * answer. Any other failure, a database one included, propagates rather
   * than reading as no conflict.
   */
  private async stagedNameConflict(plugin: Plugin): Promise<string | null> {
    try {
      return (await this.updates.describeStaging(plugin)).dataGatewayNameConflict;
    } catch (err) {
      if (
        err instanceof PluginUpdateManifestError ||
        err instanceof PluginUpdateUnknownCorePermissionError ||
        err instanceof PluginUpdateForbiddenPermissionError
      ) {
        return null;
      }

      throw err;
    }
  }
}
