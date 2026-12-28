import { AuditContextService } from '@bge/actor-context';
import { Action, ResourceType } from '@bge/database';
import { SupportedLocalesService } from '@bge/i18n';
import { AbilityService, CheckPolicies, PoliciesGuard, ScopeComposer } from '@bge/permissions';
import type { PluginModuleOptions, PluginUpdateAssessment } from '@bge/plugin';
import {
  cutText,
  MANIFEST_CATEGORY_TO_PRISMA,
  MODULE_OPTIONS_TOKEN,
  PluginExecutionPolicy,
  PluginInventoryService,
  presentArtifactChecks,
  PRISMA_RELEASE_CHANNEL_TO_MANIFEST,
} from '@bge/plugin';
import type { PluginArtifactReceipt, RegistryOutOfUse } from '@bge/plugin-artifacts';
import { PluginArtifactInstaller, PluginArtifactReceiver, PluginRegistryCatalog } from '@bge/plugin-artifacts';
import type { ManifestWarning } from '@boardgamesempire/plugin-manifest';
import {
  fixedOutboundDomains,
  outboundDomainSettings,
  outboundSettingTitleOf,
  resolveLocalizedString,
} from '@boardgamesempire/plugin-manifest';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  UploadedFile,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiExtraModels,
  ApiOperation,
  ApiResponse,
  ApiSecurity,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { switchMap } from 'rxjs/operators';
import { presentAdvisoryCheck } from './advisory-check.presentation';
import { consentActLocale } from './consent-act-locale';
import {
  hasRegistryEntry,
  InstallPluginDto,
  InstallPluginResponseDto,
  PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH,
  PluginArtifactResponseDto,
  PluginManifestRefusalDto,
  PostPluginArtifactDto,
} from './dto';
import { PluginExceptionFilter } from './filters/plugin-exception.filter';
import { presentManifestWarnings } from './issues/manifest-issue.presentation';
import type { Translated } from './issues/value-copy';
import { PluginArtifactSourceError } from './plugin-artifact-source.error';
import { presentRegistryWarning } from './registry-warning.presentation';
import { PluginArtifactUploadInterceptor } from './upload/plugin-artifact-upload.interceptor';
import type { PluginArtifactUploadedFile } from './upload/plugin-artifact-upload.storage';

/** The response before the edge renders the warnings' text in the reader's language (#1173). */
type PluginArtifactAnswer = Omit<PluginArtifactResponseDto, 'warnings'> & {
  readonly warnings: Translated<ManifestWarning>[];
};

/** The multipart body as OpenAPI documents it: the same route also takes the JSON body below. */
const UPLOAD_BODY_SCHEMA = {
  type: 'object',
  required: ['file', 'sha256'],
  properties: {
    file: { type: 'string', format: 'binary', description: 'The plugin artifact, a gzip-compressed tar archive' },
    sha256: {
      type: 'string',
      maxLength: PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH,
      description: 'The SHA-256 checksum the plugin artifact must have',
    },
  },
};

/**
 * The install ingress (#1094): a server admin posts a plugin artifact by link,
 * by upload or from a plugin registry's entry (#1097), reads what it asks for at their own pace, and installs it by
 * naming its checksum. They can run its advisory check again meanwhile (#1095). The services behind these routes, and the upload
 * interceptor ahead of the post, check the actor is a server admin before they
 * read a byte, so this edge holds the coarse `manage:plugin` gate and the
 * translation of the request. The actor comes from CLS and never from the
 * body.
 *
 * It is listed after `PluginsController` in the module, and must stay there:
 * `artifacts/:sha256` would otherwise capture `GET /plugins/artifacts/consent`
 * and `/features`, which belong to a plugin slugged `artifacts` (a valid slug,
 * deliberately not reserved). The reverse costs nothing, since no checksum is
 * either word.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@UseGuards(PoliciesGuard)
@UseFilters(PluginExceptionFilter)
// The post's body schema points at this class, which no `@Body()` type would
// register once `@ApiBody` replaces it.
@ApiExtraModels(PostPluginArtifactDto)
@ApiTags('plugins')
@Controller('plugins')
export class PluginArtifactsController {
  constructor(
    private readonly receiver: PluginArtifactReceiver,
    private readonly installer: PluginArtifactInstaller,
    private readonly inventory: PluginInventoryService,
    private readonly abilityService: AbilityService,
    private readonly auditContext: AuditContextService,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
    private readonly supportedLocales: SupportedLocalesService,
    private readonly scopeComposer: ScopeComposer,
    private readonly executionPolicy: PluginExecutionPolicy,
    private readonly catalog: PluginRegistryCatalog,
  ) {}

  @ApiOperation({
    summary: 'Post a plugin artifact, by link, by upload or from a registry entry',
    description:
      'Takes the plugin artifact as JSON `{ url, sha256 }`, which the server downloads, as multipart `file` ' +
      'and `sha256`, or as JSON `{ registry: { registrySlug, slug, version, channel } }`, a plugin registry entry ' +
      "whose release the server looks up and downloads with the entry's checksum as the expected one; `channel` " +
      'is optional and names the release channel to take the version from. The checksum is ' +
      'the one the server admin expects, and the bytes must match it; beside a registry entry it is optional, and ' +
      "must be the entry's. A plugin artifact from a registry entry must carry the slug and version the entry " +
      'lists, and records the registry it came from. The answer is ' +
      'what the artifact asks for, so the server admin can decide at their own pace: nothing is installed. The ' +
      "names and versions of the dependencies in its lockfile are looked up in npm's advisory database, and what " +
      'was found, or why it could not be checked, is in `advisoryCheck`; a failed check does not fail the post. ' +
      'Posting the same plugin artifact again answers the same, with the check run again. Unless it is installed, ' +
      'it is kept for 7 days after it was last posted or last read for an install.',
  })
  @ApiConsumes('application/json', 'multipart/form-data')
  @ApiBody({
    schema: { oneOf: [{ $ref: getSchemaPath(PostPluginArtifactDto) }, UPLOAD_BODY_SCHEMA] },
  })
  @ApiResponse({ status: Http.Ok, type: PluginArtifactResponseDto })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'None of a link, a file and a registry entry, or more than one (code PLUGIN_ARTIFACT_SOURCE), or a ' +
      'multipart upload in a form the route does not take, broken or cut off (code PLUGIN_ARTIFACT_UPLOAD_INVALID)',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.NotFound,
    description:
      'From a registry entry: this server has no registry with that slug (PLUGIN_REGISTRY_SOURCE_NOT_FOUND), or ' +
      'the registry no longer lists the plugin (PLUGIN_REGISTRY_ENTRY_NOT_FOUND)',
  })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'From a registry entry: the registry does not offer that version on the release channel named, or with none ' +
      'named on any release channel enabled for the registry or ' +
      "one of the installed plugin's extra release channels (PLUGIN_REGISTRY_RELEASE_NOT_OFFERED, with " +
      '`offeredVersion`), or the registry is switched off on this server (PLUGIN_REGISTRY_SOURCE_DISABLED)',
  })
  @ApiResponse({ status: Http.PayloadTooLarge, description: 'The plugin artifact is over the size limit' })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    type: PluginManifestRefusalDto,
    description:
      'The checksum does not match, the archive breaks an archive rule (`rule` says which), the link is refused ' +
      '(`reason` says why), the plugin manifest fails validation (PLUGIN_INSTALL_MANIFEST, with `issues`; ' +
      "a manifest asking to run in its own process where its category can't lists EXECUTION_MODE_UNSUPPORTED), " +
      "or a registry entry's plugin artifact has another slug or version than the entry lists " +
      '(PLUGIN_REGISTRY_RELEASE_MISMATCH, `field` says which), or a checksum sent beside a registry entry is not ' +
      "the entry's, refused before anything is downloaded (PLUGIN_REGISTRY_ENTRY_CHECKSUM_MISMATCH, with " +
      '`sentSha256` and `listedSha256`). A refused plugin artifact is not kept waiting.',
  })
  @ApiResponse({
    status: Http.BadGateway,
    description:
      "The download failed (`reason` says how), or a registry entry's registry could not be read " +
      '(PLUGIN_REGISTRY_UNREACHABLE, PLUGIN_REGISTRY_INDEX_MALFORMED, PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED or ' +
      'PLUGIN_REGISTRY_IDENTITY_MISMATCH, with `indexSlug`, the registry the index names)',
  })
  @ApiResponse({
    status: Http.ServiceUnavailable,
    description: 'Static analysis is unavailable on this server; an operator must fix the parser installation',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @HttpCode(Http.Ok)
  @UseInterceptors(PluginArtifactUploadInterceptor)
  @Post('artifacts')
  post(@Body() dto: PostPluginArtifactDto, @UploadedFile() file?: PluginArtifactUploadedFile) {
    const actorId = this.abilityService.getActingUserId();
    // A form that submits an empty `url` beside its file is an upload, and an
    // empty `url` alone names no link.
    const url = dto.url === undefined || dto.url === null || dto.url === '' ? undefined : dto.url;
    const registry = hasRegistryEntry(dto) ? dto.registry : undefined;
    const sources = [file, url, registry].filter((source) => source !== undefined).length;

    // 'both' means more than one source (#1097).
    if (sources > 1) {
      throw new PluginArtifactSourceError('both');
    }

    // The body requires the checksum with a link or a file; were it missing,
    // the receiver would refuse the empty value as not a checksum.
    const expectedSha256 = dto.sha256 ?? '';

    const receipt =
      file !== undefined
        ? this.receiver.receiveUpload({
            archivePath: file.path,
            sha256: file.sha256,
            bytes: file.size,
            expectedSha256,
            actorId,
          })
        : url !== undefined
          ? this.receiver.receiveByLink({ url, expectedSha256, actorId })
          : registry !== undefined
            ? this.receiver.receiveFromRegistry({
                registrySlug: registry.registrySlug,
                slug: registry.slug,
                version: registry.version,
                ...(registry.channel === undefined
                  ? {}
                  : { channel: PRISMA_RELEASE_CHANNEL_TO_MANIFEST[registry.channel] }),
                ...(dto.sha256 === undefined ? {} : { expectedSha256: dto.sha256 }),
                actorId,
              })
            : Promise.reject(new PluginArtifactSourceError('none'));

    return from(receipt).pipe(switchMap((received) => this.presentUnderCeiling(received)));
  }

  @ApiOperation({
    summary: 'Read a posted plugin artifact back',
    description:
      'The same answer as posting it: what the plugin artifact asks for, recomputed from its directory, with ' +
      'the advisory check last run, which reading does not run again. The checksum may be in either case. 404 when no plugin artifact with the checksum is waiting, whether it ' +
      'expired, was installed or was never posted.',
  })
  @ApiResponse({ status: Http.Ok, type: PluginArtifactResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.NotFound,
    description: 'No plugin artifact with this checksum is waiting to be installed',
  })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    type: PluginManifestRefusalDto,
    description:
      'The plugin manifest no longer passes validation on this server (PLUGIN_INSTALL_MANIFEST, with `issues`)',
  })
  @ApiResponse({
    status: Http.ServiceUnavailable,
    description: 'Static analysis is unavailable on this server; an operator must fix the parser installation',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  // Out of the response cache: reading it right after an install must show it gone.
  @Get('artifacts/:sha256')
  read(@Param('sha256') sha256: string) {
    // Past the cap it is not a checksum whatever it holds. Cutting it keeps the
    // 404 from echoing an arbitrarily long path segment back.
    const asked = cutText(sha256, PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH);

    return from(this.receiver.read(asked, this.abilityService.getActingUserId())).pipe(
      switchMap((received) => this.presentUnderCeiling(received)),
    );
  }

  @ApiOperation({
    summary: "Run a posted plugin artifact's advisory check again",
    description:
      "Looks the dependencies in the artifact's lockfile up in npm's advisory database again, without the " +
      'artifact being posted again, and answers as reading it does, with the new `advisoryCheck` (#1095). The new ' +
      'result replaces the old one, a failed one too, except that a check that fails never replaces a result ' +
      'written after it began. The expiry of the artifact does not move.',
  })
  @ApiResponse({ status: Http.Ok, type: PluginArtifactResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.NotFound,
    description: 'No plugin artifact with this checksum is waiting to be installed',
  })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    type: PluginManifestRefusalDto,
    description:
      'The plugin manifest no longer passes validation on this server (PLUGIN_INSTALL_MANIFEST, with `issues`)',
  })
  @ApiResponse({
    status: Http.ServiceUnavailable,
    description: 'Static analysis is unavailable on this server; an operator must fix the parser installation',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @HttpCode(Http.Ok)
  @Post('artifacts/:sha256/advisory-check')
  recheckAdvisories(@Param('sha256') sha256: string) {
    // Cut as the read cuts it.
    const asked = cutText(sha256, PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH);

    return from(this.receiver.recheckAdvisories(asked, this.abilityService.getActingUserId())).pipe(
      switchMap((received) => this.presentUnderCeiling(received)),
    );
  }

  @ApiOperation({
    summary: 'Install a posted plugin artifact by its checksum',
    description:
      'Installs the plugin artifact the checksum names, with the confirmations its read asked for. Answers 201 ' +
      "with the new plugin's inventory entry. Sending it again once it is installed, as a retry or a double click " +
      'does, answers the same and installs nothing. A wrong or missing confirmation is a 409 challenge carrying ' +
      'what it expected. The advisory confirmations are checked first (#1095): a request missing those and ' +
      'others gets the advisory 409, then the next one on the next try. The artifact response lists everything ' +
      'up front. A plugin whose registry has been switched off or removed since is still installed, with a ' +
      'warning in `registryWarning`.',
  })
  @ApiResponse({ status: Http.Created, type: InstallPluginResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.NotFound,
    description: 'No plugin artifact with this checksum is waiting to be installed',
  })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'A confirmation is missing or wrong, the plugin is already installed, someone reinstalled it at the same ' +
      "moment, or another DataGateway already has the name a data-gateway plugin's DataGateway would take. " +
      'PLUGIN_ADVISORY_CONFIRMATION: what was confirmed about the advisory check does not match what the server ' +
      'holds (`problem` says how, `expectedPackages` what it expects)',
  })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    type: PluginManifestRefusalDto,
    description:
      'PLUGIN_CONSENT_ACT_LOCALE: locale is not one this server supports. PLUGIN_INSTALL_MANIFEST: the plugin ' +
      'manifest fails validation on this server, with `issues` (EXECUTION_MODE_UNSUPPORTED among them for a ' +
      "manifest asking to run in its own process where its category can't). Also a body that fails validation.",
  })
  @ApiResponse({
    status: Http.ServiceUnavailable,
    description: 'Static analysis is unavailable on this server; an operator must fix the parser installation',
  })
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.Plugin))
  @Post('install')
  install(@Body() dto: InstallPluginDto) {
    const locale = this.auditContext.getLocale() ?? undefined;
    // The locale the artifact's read was requested in, which the install's
    // consent act records its presentation in (#1336): the one the body names,
    // refused unless this server supports it, else the request's own (#1301).
    const presentationLocale = consentActLocale(dto.locale, this.supportedLocales.getSupportedTags(), locale);

    return from(
      this.installer
        .install({
          sha256: dto.sha256,
          actorId: this.abilityService.getActingUserId(),
          shownRisks: dto.shownRisks,
          confirmCriticalSlugs: dto.confirmCriticalSlugs,
          acknowledgeForbiddenImports: dto.acknowledgeForbiddenImports,
          acknowledgeAdvisoryPackages: dto.acknowledgeAdvisoryPackages,
          confirmAdvisorySkip: dto.confirmAdvisorySkip,
          deepScan: dto.deepScan,
          locale: presentationLocale,
        })
        // Read back through the inventory, in the viewpoint the inventory's
        // own server read serves a server admin, so a client gets one shape
        // for it. This is the response's own text, so it takes the request
        // locale.
        .then(async ({ plugin }) => ({
          plugin: await this.inventory.getBySlug(plugin.slug, locale),
          // Read now, not at the artifact's read: the registry may have been
          // switched off or removed since (#1101). The install has committed,
          // so a registry that can't be read leaves the warning out.
          registryWarning: presentRegistryWarning(
            await this.catalog.outOfUseAfterCommit(plugin.slug, plugin.registrySlug),
          ),
        })),
    );
  }

  /**
   * The receipt as the actor may see it. The gates here are type-level, and
   * the receiver checks only that the key's owner is a server admin, so a key
   * whose scope names one plugin reaches these routes for an artifact of any
   * plugin. The `update` block describes the installed plugin the artifact
   * names, its grant decisions included, so it is presented only when that
   * plugin lies under the actor's `manage` ceiling, as the staging route
   * requires before it stages anything; otherwise it is null, as for a slug
   * nobody installed (#1096). Admin's rules carry no conditions, so a server
   * admin's own session always sees it. The installed plugin's execution mode
   * override is its state too, so it is withheld with the block: hidden, the
   * execution mode is worked out as for a plugin with none (#197). The
   * receiver reads the update and the installed plugin apart, so an override
   * can arrive with no block (a reinstall and an override between the two
   * reads), and the ceiling is read for it all the same. The registry the
   * installed version came from, and whether the artifact's differs, are
   * withheld the same way (#1101). The rest of the receipt is the artifact's
   * own, apart from `installedPlugin`'s state and version, which these routes
   * served before the block.
   */
  private async presentUnderCeiling(receipt: PluginArtifactReceipt): Promise<PluginArtifactAnswer> {
    const outOfUse = await this.catalog.outOfUse(receipt.artifact.registrySlug);
    const { executionModeOverride, registrySlug } = receipt.installedPlugin;
    if (receipt.update === null && executionModeOverride === null && registrySlug === null) {
      return this.present(receipt, outOfUse);
    }

    const { slug } = receipt.artifact;
    const underCeiling = await this.inventory.existsUnderCeiling(slug, (scope) =>
      this.scopeComposer.compose(ResourceType.Plugin, Action.manage, scope),
    );

    return this.present(
      underCeiling
        ? receipt
        : {
            ...receipt,
            update: null,
            installedPlugin: {
              ...receipt.installedPlugin,
              executionModeOverride: null,
              registrySlug: null,
              registryChanged: false,
            },
          },
      outOfUse,
    );
  }

  private present(receipt: PluginArtifactReceipt, outOfUse: RegistryOutOfUse | null): PluginArtifactAnswer {
    const locale = this.auditContext.getLocale() ?? undefined;
    const { defaultLocale } = this.options;
    const { artifact, assessment, installedPlugin, update } = receipt;
    const { manifest, warnings } = assessment.validated;
    const text = (value: Parameters<typeof resolveLocalizedString>[0]): string =>
      resolveLocalizedString(value, { locale: locale ?? defaultLocale, defaultLocale });
    // What will run once installed or updated: an update keeps a living
    // plugin's override, which comes first; a fresh install has none. The
    // author's request is reported beside it, never obeyed (#197).
    const executionMode = this.executionPolicy.modeOf(
      {
        category: MANIFEST_CATEGORY_TO_PRISMA[manifest.category],
        executionModeOverride: installedPlugin.executionModeOverride,
      },
      manifest,
    );

    return {
      artifact: {
        sha256: artifact.sha256,
        slug: artifact.slug,
        version: artifact.version,
        compressedBytes: artifact.compressedBytes,
        url: artifact.url,
        registrySlug: artifact.registrySlug,
        expiresAt: artifact.expiresAt,
      },
      manifest: {
        slug: manifest.slug,
        version: manifest.version,
        displayName: text(manifest.displayName),
        description: text(manifest.description),
        category: manifest.category,
        scope: manifest.scope,
        bgeCompat: manifest.bgeCompat,
        executionMode: manifest.executionMode ?? null,
        outboundDomains: [...fixedOutboundDomains(manifest)],
        outboundDomainSettings: outboundDomainSettings(manifest).map((setting) => ({
          setting,
          title: outboundSettingTitleOf(manifest, setting),
        })),
        features: manifest.features.map((feature) => ({
          name: feature.name,
          displayName: text(feature.displayName),
          description: text(feature.description),
        })),
      },
      executionMode,
      checks: [...presentArtifactChecks(assessment, locale, defaultLocale)],
      locale: locale ?? defaultLocale,
      criticalSlugsToReenter: [...assessment.criticalSlugsToReenter],
      forbiddenImportsToAccept: [...assessment.forbiddenImportsToAccept],
      dataGatewayNameConflict: assessment.dataGatewayNameConflict,
      analysis: {
        findings: [...assessment.analysis.findings],
        truncated: assessment.analysis.truncated,
        scannedFileCount: assessment.analysis.scannedFileCount,
      },
      warnings: presentManifestWarnings(warnings),
      advisoryCheck: presentAdvisoryCheck(receipt.advisoryCheck),
      installedPlugin: {
        state: installedPlugin.state,
        version: installedPlugin.version,
        registrySlug: installedPlugin.registrySlug,
        registryChanged: installedPlugin.registryChanged,
      },
      registryWarning: presentRegistryWarning(outOfUse),
      update: update === null ? null : this.presentUpdate(update),
    };
  }

  /**
   * What staging the plugin artifact as an update would do (#1096). The
   * comparison's three parts sit beside the rest, as the staged-update read
   * spells them, so a client reads one shape before and after the staging.
   */
  private presentUpdate({
    activeVersion,
    refusal,
    changes,
  }: PluginUpdateAssessment): PluginArtifactResponseDto['update'] {
    return {
      activeVersion,
      refusal,
      changes:
        changes === null
          ? null
          : {
              activatesAtOnce: changes.activatesAtOnce,
              escalations: changes.comparison.escalations,
              serverGating: changes.comparison.serverGating,
              deniedRequiredSlugs: [...changes.comparison.deniedRequiredSlugs],
              declares: { added: [...changes.declares.added], removed: [...changes.declares.removed] },
              noLongerRequested: [...changes.noLongerRequested],
              dataGatewayNameConflict: changes.dataGatewayNameConflict,
            },
    };
  }
}
