import type { Plugin } from '@bge/database';
import { DatabaseService } from '@bge/database';
import type { PluginInstallResult, ShownRisk } from '@bge/plugin';
import {
  PluginDirectoryResolverService,
  PluginGrantAuthorityService,
  PluginInstallAuthorityError,
  PluginInstallerService,
} from '@bge/plugin';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { Injectable, Logger } from '@nestjs/common';
import type { AdvisoryConfirmation } from '../advisory/advisory-confirmation';
import { ReceivedArtifactStep } from '../step/received-artifact.step';
import { PluginArtifactStore } from '../store/plugin-artifact.store';
import { removeArtifactRowBestEffort } from '../store/remove-artifact-row';

export interface InstallPluginArtifactInput extends AdvisoryConfirmation {
  /** Exact re-entry of every forbidden import static analysis reported. */
  readonly acknowledgeForbiddenImports?: readonly string[];

  readonly actorId: string;

  /** Exact re-entry of every Critical permission slug the install will grant. */
  readonly confirmCriticalSlugs?: readonly string[];

  /** Extend static analysis into node_modules; its findings only advise. */
  readonly deepScan?: boolean;

  /** The locale the server admin read the requested permissions in, which the install's consent act records (#1336). */
  readonly locale?: string;

  /** The checksum of a received plugin artifact, as its receipt names it, in either case. */
  readonly sha256: string;

  /** The risk the artifact read showed for each server-scope requested permission (#1336). */
  readonly shownRisks?: readonly ShownRisk[];
}

/**
 * The installed plugin's row. A first install answers the runtime's whole
 * result; an install that was already done answers the row alone, because
 * nothing ran (#1094).
 */
export type PluginArtifactInstallResult = Pick<PluginInstallResult, 'plugin'>;

/**
 * Installs a received plugin artifact by its checksum (#1094). The artifact's
 * row supplies its slug and its link or registry, which the install records
 * as provenance. Once the plugin is installed the row has done its job, and
 * is deleted.
 *
 * An install that is already done, as after a double click or a retry after a
 * lost response, answers with the plugin that runs the checksum, and runs and
 * emits nothing: a state change already at its target answers 2xx with the
 * current record (ADR-0002). Two such installs at once both find nothing
 * installed and both run; the one that loses the race answers the same way,
 * from the plugin the winner installed, whether it loses at the install or
 * finds the row already deleted.
 */
@Injectable()
export class PluginArtifactInstaller {
  private readonly logger = new Logger(PluginArtifactInstaller.name);
  private readonly step: ReceivedArtifactStep;

  constructor(
    private readonly store: PluginArtifactStore,
    private readonly installer: PluginInstallerService,
    directories: PluginDirectoryResolverService,
    authority: PluginGrantAuthorityService,
    private readonly db: DatabaseService,
  ) {
    this.step = new ReceivedArtifactStep(store, directories, authority, this.logger);
  }

  install(input: InstallPluginArtifactInput): Promise<PluginArtifactInstallResult> {
    return this.step.run<PluginArtifactInstallResult>({
      actorId: input.actorId,
      requestedSha256: input.sha256,
      advisoryConfirmation: {
        acknowledgeAdvisoryPackages: input.acknowledgeAdvisoryPackages,
        confirmAdvisorySkip: input.confirmAdvisorySkip,
      },
      notServerAdmin: () => new PluginInstallAuthorityError(input.actorId),
      alreadyDone: async (sha256) => {
        const installed = await this.installedFrom(sha256);
        if (installed === null) {
          return null;
        }

        // A row posted again since has nothing left to install.
        await removeArtifactRowBestEffort(
          this.store,
          this.logger,
          sha256,
          `Plugin '${installed.slug}' is already installed from this artifact`,
        );

        return { plugin: installed };
      },
      winner: async (sha256) => {
        const installed = await this.installedFrom(sha256);
        return installed === null ? null : { plugin: installed };
      },
      handOff: (artifact, directory, advisoryCheck) =>
        this.installer.install({
          advisoryCheck,
          directory,
          url: artifact.url ?? undefined,
          registrySlug: artifact.registrySlug ?? undefined,
          installerId: input.actorId,
          shownRisks: input.shownRisks,
          confirmCriticalSlugs: input.confirmCriticalSlugs,
          acknowledgeForbiddenImports: input.acknowledgeForbiddenImports,
          deepScan: input.deepScan,
          locale: input.locale,
        }),
      situation: (result) => `Plugin '${result.plugin.slug}' is installed`,
    });
  }

  /** The living plugin that runs this checksum, if any. */
  private installedFrom(sha256: PluginArtifactSha256): Promise<Plugin | null> {
    return this.db.plugin.findFirst({ where: { installedSha256: sha256, uninstalledAt: null } });
  }
}
