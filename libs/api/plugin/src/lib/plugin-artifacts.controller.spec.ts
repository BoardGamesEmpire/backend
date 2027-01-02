import type { AuditContextService } from '@bge/actor-context';
import {
  Action,
  PluginCategory,
  PluginExecutionMode,
  PluginReleaseChannel,
  ResourceType,
  RiskLevel,
} from '@bge/database';
import type { SupportedLocalesService } from '@bge/i18n';
import { I18nResponseInterceptor } from '@bge/i18n';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard, ScopeComposer } from '@bge/permissions';
import type { PluginInventoryService, PluginUpdateAssessment } from '@bge/plugin';
import { PluginConsentActLocaleError, PluginExecutionPolicy } from '@bge/plugin';
import type { MockAbilityService } from '@bge/testing';
import { createMockAbilityService, MOCK_ACTING_USER_ID } from '@bge/testing';
import { ManifestWarningCode } from '@boardgamesempire/plugin-manifest';
import type { ExecutionContext } from '@nestjs/common';
import 'reflect-metadata';
import { firstValueFrom, of } from 'rxjs';
import { PluginArtifactSourceError } from './plugin-artifact-source.error';
import { PluginArtifactsController } from './plugin-artifacts.controller';

const SHA = 'a'.repeat(64);
const SHOWN_RISKS = [{ permissionSlug: 'feedback:read', riskLevel: RiskLevel.Medium }];
const SUPPORTED_LOCALES = { getSupportedTags: () => ['en', 'de'] } as unknown as SupportedLocalesService;
const EXPIRES = new Date('2026-11-12T00:00:00.000Z');
const CHECKED_AT = new Date('2026-11-05T12:00:00.000Z');
/** The inventory detail the install answers with, in its current shape (#197). */
const INVENTORY_DETAIL = {
  slug: 'acme.demo-sink',
  executionMode: { effective: 'InProcess', requested: 'InProcess', override: null },
  notRunning: [],
};

// DataGateway plugins can run in a separate process here, as they will once
// the driver proxy ships; nothing else can (#197).
const POLICY = new PluginExecutionPolicy(new Set([PluginCategory.DataGateway]), '26.14.0');

const manifest = {
  slug: 'acme.demo-sink',
  version: '1.2.0',
  bgeCompat: '>=1.0.0',
  category: 'integration',
  scope: 'server',
  displayName: { en: 'Demo Sink', de: 'Demo-Senke' },
  description: { en: 'Sinks events', de: 'Schluckt Ereignisse' },
  features: [{ name: 'digest', displayName: { en: 'Digest', de: 'Zusammenfassung' }, description: { en: 'Weekly' } }],
  network: { outboundDomains: ['example.test'] },
  config: {},
};

const receipt = (state: 'none' | 'installed' | 'uninstalled' = 'none') => ({
  artifact: {
    sha256: SHA,
    slug: 'acme.demo-sink',
    version: '1.2.0',
    compressedBytes: 1234,
    url: 'https://example.test/acme.demo-sink.tgz',
    registrySlug: null,
    expiresAt: EXPIRES,
  },
  directory: {},
  assessment: {
    validated: {
      manifest,
      warnings: [],
      permissionChecks: [
        {
          slug: 'manage:game',
          canonicalSlug: 'manage:game',
          origin: 'core',
          required: true,
          consentScope: 'server',
          reason: { en: 'Keeps games in sync', de: 'Hält Spiele aktuell' },
        },
      ],
    },
    corePermissions: new Map([['manage:game', { riskLevel: 'High' }]]),
    criticalSlugsToReenter: ['manage:game'],
    forbiddenImportsToAccept: ['axios'],
    analysis: { findings: [], scannedFileCount: 3, deepScannedFileCount: 0, truncated: false },
    dataGatewayNameConflict: null as string | null,
  },
  installedPlugin: {
    state,
    version: state === 'none' ? null : '1.0.0',
    executionModeOverride: null as PluginExecutionMode | null,
    registrySlug: null as string | null,
    registryChanged: false,
  },
  // What staging it as an update would do (#1096): nothing, for a slug nobody installed.
  update: null as PluginUpdateAssessment | null,
  advisoryCheck: {
    checkedAt: CHECKED_AT,
    failure: null,
    findings: [
      {
        advisoryUrl: 'https://github.com/advisories/GHSA-xxxx',
        packageName: 'left-pad',
        severity: 'high' as const,
        title: 'A problem',
        version: '1.0.0',
      },
    ],
    outcome: 'Checked' as const,
    upstreamStatus: null,
  },
});

const ESCALATION = { kind: 'outbound-domain-added', domain: 'api.example.test' } as const;

// An update of an installed 1.0.0 that server-gates on a new outbound domain (#1096).
const UPDATE = {
  activeVersion: '1.0.0',
  refusal: null,
  changes: {
    comparison: {
      escalations: [ESCALATION],
      serverGating: true,
      deniedRequiredSlugs: ['feedback:read'],
      householdReconsentSlugs: ['calendar:read'],
      serverRiskEscalatedSlugs: [],
      userReconsentSlugs: [],
    },
    activatesAtOnce: false,
    declares: { added: ['plugin|acme.demo-sink|manage:digest'], removed: [] },
    noLongerRequested: ['feedback:write'],
    dataGatewayNameConflict: null,
  },
};

const UPLOADED = { path: '/plugins/.incoming/x.tgz', size: 4096, sha256: 'b'.repeat(64) } as never;

describe('PluginArtifactsController (#1094)', () => {
  let controller: PluginArtifactsController;
  let receiver: {
    read: jest.Mock;
    receiveByLink: jest.Mock;
    receiveFromRegistry: jest.Mock;
    receiveUpload: jest.Mock;
    recheckAdvisories: jest.Mock;
  };
  let installer: { install: jest.Mock };
  let catalog: { outOfUse: jest.Mock; outOfUseAfterCommit: jest.Mock };
  let inventory: jest.Mocked<Pick<PluginInventoryService, 'getBySlug' | 'existsUnderCeiling'>>;
  let auditContext: jest.Mocked<Pick<AuditContextService, 'getLocale'>>;
  let abilityService: MockAbilityService;
  let scopeComposer: ScopeComposer;

  const build = (defaultLocale: string) =>
    new PluginArtifactsController(
      receiver as never,
      installer as never,
      inventory as never,
      abilityService as never,
      auditContext as never,
      { defaultLocale } as never,
      SUPPORTED_LOCALES,
      scopeComposer,
      POLICY,
      catalog as never,
    );

  beforeEach(() => {
    receiver = {
      receiveByLink: jest.fn().mockResolvedValue(receipt()),
      receiveFromRegistry: jest.fn().mockResolvedValue(receipt()),
      receiveUpload: jest.fn().mockResolvedValue(receipt()),
      read: jest.fn().mockResolvedValue(receipt('installed')),
      recheckAdvisories: jest.fn().mockResolvedValue(receipt()),
    };
    installer = { install: jest.fn().mockResolvedValue({ plugin: { slug: 'acme.demo-sink', registrySlug: null } }) };
    catalog = {
      outOfUse: jest.fn().mockResolvedValue(null),
      outOfUseAfterCommit: jest.fn().mockResolvedValue(null),
    };
    inventory = {
      getBySlug: jest.fn().mockResolvedValue(INVENTORY_DETAIL as never),
      existsUnderCeiling: jest.fn().mockResolvedValue(true),
    };
    auditContext = { getLocale: jest.fn().mockReturnValue(null) };
    abilityService = createMockAbilityService();
    scopeComposer = new ScopeComposer(abilityService as never);
    controller = new PluginArtifactsController(
      receiver as never,
      installer as never,
      inventory as never,
      abilityService as never,
      auditContext as never,
      { defaultLocale: 'en' } as never,
      SUPPORTED_LOCALES,
      scopeComposer,
      POLICY,
      catalog as never,
    );
  });

  afterEach(() => jest.clearAllMocks());

  describe('POST /plugins/artifacts', () => {
    it('downloads a posted link as the acting server admin and answers with what the artifact asks for (#1094)', async () => {
      const result = await firstValueFrom(
        controller.post({ url: 'https://example.test/acme.demo-sink.tgz', sha256: SHA }),
      );

      expect(receiver.receiveByLink).toHaveBeenCalledWith({
        url: 'https://example.test/acme.demo-sink.tgz',
        expectedSha256: SHA,
        actorId: MOCK_ACTING_USER_ID,
      });
      expect(receiver.receiveUpload).not.toHaveBeenCalled();
      expect(result).toEqual(
        expect.objectContaining({
          artifact: expect.objectContaining({ sha256: SHA, slug: 'acme.demo-sink', expiresAt: EXPIRES }),
          criticalSlugsToReenter: ['manage:game'],
          forbiddenImportsToAccept: ['axios'],
          analysis: { findings: [], truncated: false, scannedFileCount: 3 },
          warnings: [],
          installedPlugin: { state: 'none', version: null, registrySlug: null, registryChanged: false },
        }),
      );
    });

    it("answers the manifest's warnings with their text left for the edge to translate (#1173)", async () => {
      const warning = {
        code: ManifestWarningCode.IN_PROCESS_REQUESTED,
        path: 'executionMode',
        message: 'The plugin asks to run inside the server.',
        params: {},
      };
      const received = receipt();
      const { assessment } = received;
      receiver.receiveByLink.mockResolvedValue({
        ...received,
        assessment: { ...assessment, validated: { ...assessment.validated, warnings: [warning] } },
      } as never);

      const result = await firstValueFrom(
        controller.post({ url: 'https://example.test/acme.demo-sink.tgz', sha256: SHA }, undefined),
      );

      expect(result.warnings).toEqual([
        { ...warning, message: expect.objectContaining({ key: 'errors.plugin_manifest.in_process_requested' }) },
      ]);

      // The app's response interceptor is what translates it.
      const edge = new I18nResponseInterceptor(
        { translate: (key: string, { lang }: { lang: string }) => `${lang}:${key}` } as never,
        { getLocale: () => 'de' } as never,
      );
      const http = { getType: () => 'http' } as ExecutionContext;

      await expect(firstValueFrom(edge.intercept(http, { handle: () => of(result) }))).resolves.toMatchObject({
        warnings: [{ ...warning, message: 'de:errors.plugin_manifest.in_process_requested' }],
      });
    });

    it("warns on every artifact answer when the artifact's registry is switched off (#1101)", async () => {
      const received = receipt();
      const fromAcme = { ...received, artifact: { ...received.artifact, registrySlug: 'acme' } };
      receiver.receiveByLink.mockResolvedValue(fromAcme);
      receiver.read.mockResolvedValue(fromAcme);
      receiver.recheckAdvisories.mockResolvedValue(fromAcme);
      catalog.outOfUse.mockResolvedValue({ registrySlug: 'acme', state: 'switched_off' });

      const answers = [
        await firstValueFrom(controller.post({ url: 'https://example.test/acme.demo-sink.tgz', sha256: SHA })),
        await firstValueFrom(controller.read(SHA)),
        await firstValueFrom(controller.recheckAdvisories(SHA)),
      ];

      expect(catalog.outOfUse.mock.calls).toEqual([['acme'], ['acme'], ['acme']]);
      for (const { registryWarning } of answers) {
        expect(registryWarning).toEqual({
          code: 'PLUGIN_REGISTRY_SWITCHED_OFF',
          message: expect.objectContaining({
            key: 'errors.plugin.registry_warning_switched_off',
            args: { registrySlug: 'acme' },
          }),
          registrySlug: 'acme',
        });
      }
    });

    it('hands an upload to the receiver with the counted checksum and size (#1094)', async () => {
      await firstValueFrom(controller.post({ sha256: SHA }, UPLOADED));

      expect(receiver.receiveUpload).toHaveBeenCalledWith({
        archivePath: '/plugins/.incoming/x.tgz',
        sha256: 'b'.repeat(64),
        bytes: 4096,
        expectedSha256: SHA,
        actorId: MOCK_ACTING_USER_ID,
      });
      expect(receiver.receiveByLink).not.toHaveBeenCalled();
    });

    it('a link and a file together are refused with PluginArtifactSourceError (#1094)', () => {
      expect(() => controller.post({ url: 'https://example.test/x.tgz', sha256: SHA }, UPLOADED)).toThrow(
        PluginArtifactSourceError,
      );
      expect(receiver.receiveByLink).not.toHaveBeenCalled();
      expect(receiver.receiveUpload).not.toHaveBeenCalled();
    });

    it('says both when a link and a file arrive together (#1094)', () => {
      expect.assertions(1);
      try {
        controller.post({ url: 'https://example.test/x.tgz', sha256: SHA }, UPLOADED);
      } catch (error) {
        expect((error as PluginArtifactSourceError).reason).toBe('both');
      }
    });

    it('neither a link nor a file is refused with PluginArtifactSourceError none (#1094)', async () => {
      const refused = await firstValueFrom(controller.post({ sha256: SHA })).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(PluginArtifactSourceError);
      expect((refused as PluginArtifactSourceError).reason).toBe('none');
      expect(receiver.receiveByLink).not.toHaveBeenCalled();
      expect(receiver.receiveUpload).not.toHaveBeenCalled();
    });

    describe('from a registry entry (#1097)', () => {
      const REGISTRY_ENTRY = { registrySlug: 'bge-official', slug: 'acme.demo-sink', version: '1.2.0' };

      it('passes a registry entry and the actor to receiveFromRegistry', async () => {
        await firstValueFrom(controller.post({ registry: REGISTRY_ENTRY }));

        expect(receiver.receiveFromRegistry).toHaveBeenCalledWith({
          registrySlug: 'bge-official',
          slug: 'acme.demo-sink',
          version: '1.2.0',
          actorId: MOCK_ACTING_USER_ID,
        });
        expect(receiver.receiveByLink).not.toHaveBeenCalled();
        expect(receiver.receiveUpload).not.toHaveBeenCalled();
      });

      // The API spells a release channel as its Prisma enum does; the catalog
      // takes the manifest's word (#1101).
      it('passes a named release channel on as the manifest spells it (#1101)', async () => {
        await firstValueFrom(controller.post({ registry: { ...REGISTRY_ENTRY, channel: PluginReleaseChannel.Beta } }));

        expect(receiver.receiveFromRegistry).toHaveBeenCalledWith({
          registrySlug: 'bge-official',
          slug: 'acme.demo-sink',
          version: '1.2.0',
          channel: 'beta',
          actorId: MOCK_ACTING_USER_ID,
        });
      });

      it('passes a checksum sent beside the entry on, for the receiver to cross-check', async () => {
        await firstValueFrom(controller.post({ registry: REGISTRY_ENTRY, sha256: SHA }));

        expect(receiver.receiveFromRegistry).toHaveBeenCalledWith({
          registrySlug: 'bge-official',
          slug: 'acme.demo-sink',
          version: '1.2.0',
          expectedSha256: SHA,
          actorId: MOCK_ACTING_USER_ID,
        });
      });

      it('refuses a link and a registry entry together as both', () => {
        expect.assertions(3);
        try {
          controller.post({ url: 'https://example.test/x.tgz', sha256: SHA, registry: REGISTRY_ENTRY });
        } catch (error) {
          expect((error as PluginArtifactSourceError).reason).toBe('both');
        }

        expect(receiver.receiveByLink).not.toHaveBeenCalled();
        expect(receiver.receiveFromRegistry).not.toHaveBeenCalled();
      });

      it('refuses a file and a registry entry together as both', () => {
        expect(() => controller.post({ sha256: SHA, registry: REGISTRY_ENTRY }, UPLOADED)).toThrow(
          expect.objectContaining({ name: 'PluginArtifactSourceError', reason: 'both' }),
        );
        expect(receiver.receiveUpload).not.toHaveBeenCalled();
        expect(receiver.receiveFromRegistry).not.toHaveBeenCalled();
      });

      it('treats a null registry as no entry', async () => {
        const refused = await firstValueFrom(controller.post({ sha256: SHA, registry: null as never })).catch(
          (error: unknown) => error,
        );

        expect(refused).toBeInstanceOf(PluginArtifactSourceError);
        expect((refused as PluginArtifactSourceError).reason).toBe('none');
        expect(receiver.receiveFromRegistry).not.toHaveBeenCalled();
      });
    });

    it('lists the fixed domains apart from the settings the plugin takes hosts from (#1293)', async () => {
      const artifact = receipt();
      artifact.assessment.validated.manifest = {
        ...manifest,
        network: {
          outboundDomains: [{ setting: 'address' }, 'api.example.test:8443', { setting: 'mirror' }],
        },
        config: {
          server: {
            schema: {
              properties: {
                address: { type: 'string', format: 'uri', title: 'Server address' },
                mirror: { type: 'string', format: 'uri' },
              },
            },
            secrets: [],
          },
        },
      } as unknown as typeof manifest;
      receiver.receiveByLink.mockResolvedValue(artifact);

      const answer = await firstValueFrom(controller.post({ url: 'https://example.test/x.tgz', sha256: SHA }));

      expect(answer.manifest).toMatchObject({
        outboundDomains: ['api.example.test:8443'],
        outboundDomainSettings: [
          { setting: 'address', title: 'Server address' },
          { setting: 'mirror', title: null },
        ],
      });
    });

    it('localizes the manifest text and the checks with the request locale (#1094)', async () => {
      auditContext.getLocale.mockReturnValue('de');
      const german = await firstValueFrom(controller.post({ url: 'https://example.test/x.tgz', sha256: SHA }));

      expect(german.manifest.displayName).toBe('Demo-Senke');
      expect(german.manifest.features[0]).toEqual({
        name: 'digest',
        displayName: 'Zusammenfassung',
        description: 'Weekly',
      });
      expect(german.checks[0]?.reason.value).toBe('Hält Spiele aktuell');
      // What an install sends back as its locale (#1301).
      expect(german.locale).toBe('de');
    });

    it('falls back to the module default locale when the request has none (#1094)', async () => {
      auditContext.getLocale.mockReturnValue(null);
      const german = await firstValueFrom(build('de').post({ url: 'https://example.test/x.tgz', sha256: SHA }));

      expect(german.manifest.displayName).toBe('Demo-Senke');
      expect(german.checks[0]?.reason.value).toBe('Hält Spiele aktuell');
      expect(german.executionMode.effective).toBe(PluginExecutionMode.InProcess);
      expect(german.locale).toBe('de');
    });

    // What will run is worked out with no override, as for a fresh install,
    // in the inventory's shape; the manifest block keeps the author's own
    // words, which are reported, never obeyed (#197).
    it('the receipt reports the execution mode reading, and the manifest its own request (#197)', async () => {
      const read = async (overrides: Record<string, unknown>) => {
        const artifact = receipt();
        artifact.assessment.validated.manifest = { ...manifest, ...overrides } as typeof manifest;
        receiver.receiveByLink.mockResolvedValue(artifact);

        return firstValueFrom(controller.post({ url: 'https://example.test/x.tgz', sha256: SHA }));
      };

      const silent = await read({});
      const gateway = await read({ category: 'data-gateway', executionMode: 'in-process' });
      const integration = await read({ executionMode: 'separate-process' });

      expect(silent.executionMode).toEqual({
        effective: PluginExecutionMode.InProcess,
        requested: null,
        override: null,
      });
      expect(silent.manifest.executionMode).toBeNull();
      expect(gateway.executionMode).toEqual({
        effective: PluginExecutionMode.SeparateProcess,
        requested: PluginExecutionMode.InProcess,
        override: null,
      });
      expect(gateway.manifest.executionMode).toBe('in-process');
      expect(integration.executionMode).toEqual({
        effective: PluginExecutionMode.InProcess,
        requested: PluginExecutionMode.SeparateProcess,
        override: null,
      });
      expect(integration.manifest.executionMode).toBe('separate-process');
      expect(integration.manifest).not.toHaveProperty('requestedExecutionMode');
    });

    // An update keeps the living plugin's override, which comes first in
    // working out the mode; an uninstalled or absent plugin has none (#197).
    it("the receipt for an update reports the installed plugin's override (#197)", async () => {
      const read = async (
        state: 'none' | 'installed' | 'uninstalled',
        executionModeOverride: PluginExecutionMode | null,
        overrides: Record<string, unknown>,
      ) => {
        const artifact = receipt(state);
        artifact.installedPlugin.executionModeOverride = executionModeOverride;
        artifact.assessment.validated.manifest = { ...manifest, ...overrides } as typeof manifest;
        artifact.update = state === 'installed' ? UPDATE : null;
        receiver.receiveByLink.mockResolvedValue(artifact);

        return (await firstValueFrom(controller.post({ url: 'https://example.test/x.tgz', sha256: SHA })))
          .executionMode;
      };

      const keptInProcess = await read('installed', PluginExecutionMode.InProcess, { category: 'data-gateway' });
      const keptApart = await read('installed', PluginExecutionMode.SeparateProcess, {
        executionMode: 'in-process',
      });
      const fresh = await read('uninstalled', null, { category: 'data-gateway' });

      expect(keptInProcess).toEqual({
        effective: PluginExecutionMode.InProcess,
        requested: null,
        override: PluginExecutionMode.InProcess,
      });
      expect(keptApart).toEqual({
        effective: PluginExecutionMode.SeparateProcess,
        requested: PluginExecutionMode.InProcess,
        override: PluginExecutionMode.SeparateProcess,
      });
      expect(fresh).toEqual({ effective: PluginExecutionMode.SeparateProcess, requested: null, override: null });
    });

    it('answers with no DataGateway name conflict when the install would meet none (#1083)', async () => {
      const result = await firstValueFrom(controller.post({ url: 'https://example.test/x.tgz', sha256: SHA }));

      expect(result.dataGatewayNameConflict).toBeNull();
    });

    it('answers with the DataGateway name the install would find taken, ahead of the install (#1083)', async () => {
      const conflicted = receipt();
      conflicted.assessment.dataGatewayNameConflict = 'Demo Gateway';
      receiver.receiveByLink.mockResolvedValue(conflicted);

      const result = await firstValueFrom(controller.post({ url: 'https://example.test/x.tgz', sha256: SHA }));

      expect(result.dataGatewayNameConflict).toBe('Demo Gateway');
    });

    it('presents the update block, spelling the comparison as the staged-update read does (#1096)', async () => {
      const installed = receipt('installed');
      installed.update = UPDATE;
      receiver.receiveByLink.mockResolvedValue(installed);

      const result = await firstValueFrom(controller.post({ url: 'https://example.test/x.tgz', sha256: SHA }));

      // The comparison's three parts sit beside the rest, as on
      // GET /plugins/:slug/update/pending; the re-consent slug lists stay out.
      expect(result.update).toEqual({
        activeVersion: '1.0.0',
        refusal: null,
        changes: {
          activatesAtOnce: false,
          escalations: [ESCALATION],
          serverGating: true,
          deniedRequiredSlugs: ['feedback:read'],
          declares: { added: ['plugin|acme.demo-sink|manage:digest'], removed: [] },
          noLongerRequested: ['feedback:write'],
          dataGatewayNameConflict: null,
        },
      });
    });

    it('presents no update block for a slug nobody installed', async () => {
      const result = await firstValueFrom(controller.post({ url: 'https://example.test/x.tgz', sha256: SHA }));

      expect(result.update).toBeNull();
      // Nothing to withhold, so no ceiling is read.
      expect(inventory.existsUnderCeiling).not.toHaveBeenCalled();
    });

    it('presents a taken DataGateway name as the refusal for an update that would be activated at once (#1096)', async () => {
      const installed = receipt('installed');
      installed.update = {
        activeVersion: '1.0.0',
        refusal: 'data_gateway_name_taken',
        changes: {
          ...UPDATE.changes,
          comparison: { ...UPDATE.changes.comparison, escalations: [], serverGating: false, deniedRequiredSlugs: [] },
          activatesAtOnce: true,
          dataGatewayNameConflict: 'Demo Gateway',
        },
      };
      receiver.read.mockResolvedValue(installed);

      const result = await firstValueFrom(controller.read(SHA));

      expect(result.update?.refusal).toBe('data_gateway_name_taken');
      expect(result.update?.changes).toEqual(
        expect.objectContaining({ activatesAtOnce: true, dataGatewayNameConflict: 'Demo Gateway' }),
      );
    });

    it.each([undefined, null, ''])('treats a url of %p beside a file as an upload (#1094)', async (url) => {
      await firstValueFrom(controller.post({ sha256: SHA, url: url as never }, UPLOADED));

      expect(receiver.receiveUpload).toHaveBeenCalled();
      expect(receiver.receiveByLink).not.toHaveBeenCalled();
    });

    it.each([null, ''])('treats a url of %p with no file as none, not a link (#1094)', async (url) => {
      const refused = await firstValueFrom(controller.post({ sha256: SHA, url: url as never })).catch(
        (error: unknown) => error,
      );

      expect(refused).toBeInstanceOf(PluginArtifactSourceError);
      expect((refused as PluginArtifactSourceError).reason).toBe('none');
      expect(receiver.receiveByLink).not.toHaveBeenCalled();
    });

    it('answers 200, not 201, because the post may only find what is already there (#1094)', () => {
      expect(Reflect.getMetadata('__httpCode__', PluginArtifactsController.prototype.post)).toBe(200);
    });
  });

  describe('GET /plugins/artifacts/:sha256', () => {
    it('reads the artifact back as the acting server admin with the same body (#1094)', async () => {
      const result = await firstValueFrom(controller.read(SHA));

      expect(receiver.read).toHaveBeenCalledWith(SHA, MOCK_ACTING_USER_ID);
      expect(result.installedPlugin).toEqual({
        state: 'installed',
        version: '1.0.0',
        registrySlug: null,
        registryChanged: false,
      });
      expect(result.artifact.sha256).toBe(SHA);
    });

    it('cuts a route value past 128 characters so the not-found answer cannot echo it (#1094)', async () => {
      await firstValueFrom(controller.read('z'.repeat(5000)));

      expect(receiver.read).toHaveBeenCalledWith('z'.repeat(128), MOCK_ACTING_USER_ID);
    });

    it('cuts a route value before a character that crosses the cut (#1173)', async () => {
      await firstValueFrom(controller.read(`${'z'.repeat(127)}😀`));

      expect(receiver.read).toHaveBeenCalledWith('z'.repeat(127), MOCK_ACTING_USER_ID);
    });

    it('passes a route value of exactly 128 characters as it is (#1094)', async () => {
      await firstValueFrom(controller.read('y'.repeat(128)));

      expect(receiver.read).toHaveBeenCalledWith('y'.repeat(128), MOCK_ACTING_USER_ID);
    });
  });

  describe("the artifact's advisory check (#1095)", () => {
    it('is part of what posting and reading answer (#1095)', async () => {
      const posted = await firstValueFrom(
        controller.post({ url: 'https://example.test/acme.demo-sink.tgz', sha256: SHA }),
      );
      const read = await firstValueFrom(controller.read(SHA));

      for (const answered of [posted, read]) {
        expect(answered.advisoryCheck).toMatchObject({
          outcome: 'Checked',
          code: 'PLUGIN_ADVISORY_CHECKED_FOUND',
          checkedAt: CHECKED_AT,
          packagesToReenter: ['left-pad'],
          skipConfirmationRequired: false,
        });
      }
    });

    it('runs again as the acting server admin, and answers as the read does (#1095)', async () => {
      const result = await firstValueFrom(controller.recheckAdvisories(SHA));

      expect(receiver.recheckAdvisories).toHaveBeenCalledWith(SHA, MOCK_ACTING_USER_ID);
      expect(result.artifact.sha256).toBe(SHA);
      expect(result.advisoryCheck.packagesToReenter).toEqual(['left-pad']);
    });

    it('cuts a route value past 128 characters before running it again (#1095)', async () => {
      await firstValueFrom(controller.recheckAdvisories('z'.repeat(5000)));

      expect(receiver.recheckAdvisories).toHaveBeenCalledWith('z'.repeat(128), MOCK_ACTING_USER_ID);
    });

    it('cuts a route value before a character that crosses the cut, before running it again (#1173)', async () => {
      await firstValueFrom(controller.recheckAdvisories(`${'z'.repeat(127)}😀`));

      expect(receiver.recheckAdvisories).toHaveBeenCalledWith('z'.repeat(127), MOCK_ACTING_USER_ID);
    });

    it('answers 200, not 201: it creates nothing (#1095)', () => {
      expect(Reflect.getMetadata('__httpCode__', PluginArtifactsController.prototype.recheckAdvisories)).toBe(200);
    });

    it('passes the advisory confirmations on to the install (#1095)', async () => {
      await firstValueFrom(
        controller.install({
          sha256: SHA,
          shownRisks: SHOWN_RISKS,
          acknowledgeAdvisoryPackages: ['left-pad'],
          confirmAdvisorySkip: true,
        }),
      );

      expect(installer.install).toHaveBeenCalledWith(
        expect.objectContaining({ acknowledgeAdvisoryPackages: ['left-pad'], confirmAdvisorySkip: true }),
      );
    });

    it('names the advisory refusal in the install route description and its 409 (#1095)', () => {
      const install = PluginArtifactsController.prototype.install;
      const operation = Reflect.getMetadata('swagger/apiOperation', install) as { description: string };
      const responses = Reflect.getMetadata('swagger/apiResponse', install) as Record<string, { description: string }>;

      expect(operation.description).toContain('advisory confirmations are checked first');
      expect(responses['409']?.description).toContain('PLUGIN_ADVISORY_CONFIRMATION');
    });
  });

  describe('POST /plugins/install', () => {
    it('installs by checksum as the acting server admin with the confirmations it was sent (#1094)', async () => {
      await firstValueFrom(
        controller.install({
          sha256: SHA,
          shownRisks: SHOWN_RISKS,
          confirmCriticalSlugs: ['manage:game'],
          acknowledgeForbiddenImports: ['axios'],
          deepScan: true,
        }),
      );

      expect(installer.install).toHaveBeenCalledWith({
        sha256: SHA,
        actorId: MOCK_ACTING_USER_ID,
        shownRisks: SHOWN_RISKS,
        confirmCriticalSlugs: ['manage:game'],
        acknowledgeForbiddenImports: ['axios'],
        deepScan: true,
      });
    });

    it("passes the request locale to the install, which records its consent act's presentation in it (#1336)", async () => {
      auditContext.getLocale.mockReturnValue('de');

      await firstValueFrom(controller.install({ sha256: SHA, shownRisks: SHOWN_RISKS }));

      expect(installer.install).toHaveBeenCalledWith(expect.objectContaining({ locale: 'de' }));
    });

    // The install's consent act stores what the artifact's read showed, so it
    // renders in the locale the body names (#1301). The answer's read-back
    // stays in the request locale: it is this response's text, not the act's.
    it('passes the supported locale the body names to the install, not the request locale (#1301)', async () => {
      auditContext.getLocale.mockReturnValue('en');

      await firstValueFrom(controller.install({ sha256: SHA, shownRisks: SHOWN_RISKS, locale: 'de' }));

      expect(installer.install).toHaveBeenCalledWith(expect.objectContaining({ locale: 'de' }));
      expect(inventory.getBySlug).toHaveBeenCalledWith('acme.demo-sink', 'en');
    });

    it('refuses a locale the server does not support before anything is installed (#1301)', () => {
      expect(() => controller.install({ sha256: SHA, shownRisks: SHOWN_RISKS, locale: 'xx' })).toThrow(
        PluginConsentActLocaleError,
      );
      expect(installer.install).not.toHaveBeenCalled();
    });

    it('answers with the new plugin read back through the inventory, in the request locale (#1094)', async () => {
      auditContext.getLocale.mockReturnValue('de');

      const result = await firstValueFrom(controller.install({ sha256: SHA, shownRisks: SHOWN_RISKS }));

      expect(inventory.getBySlug).toHaveBeenCalledWith('acme.demo-sink', 'de');
      expect(result).toEqual({ plugin: INVENTORY_DETAIL, registryWarning: null });
    });

    // It may have been switched off after the server admin read the artifact,
    // so the install says so itself.
    it('warns when the registry the plugin came from is switched off or removed (#1101)', async () => {
      installer.install.mockResolvedValue({ plugin: { slug: 'acme.demo-sink', registrySlug: 'acme' } });
      catalog.outOfUseAfterCommit.mockResolvedValue({ registrySlug: 'acme', state: 'removed' });

      const result = await firstValueFrom(controller.install({ sha256: SHA, shownRisks: SHOWN_RISKS }));

      expect(catalog.outOfUseAfterCommit).toHaveBeenCalledWith('acme.demo-sink', 'acme');
      expect(result.registryWarning).toMatchObject({ code: 'PLUGIN_REGISTRY_REMOVED', registrySlug: 'acme' });
    });

    it('answers the installed plugin without a warning when its registry could not be read (#1101)', async () => {
      catalog.outOfUseAfterCommit.mockResolvedValue(undefined);

      const result = await firstValueFrom(controller.install({ sha256: SHA, shownRisks: SHOWN_RISKS }));

      expect(result.plugin).toEqual(INVENTORY_DETAIL);
      expect(result.registryWarning).toBeUndefined();
    });

    it('answers 201, the default for a POST that creates (#1094)', () => {
      expect(Reflect.getMetadata('__httpCode__', PluginArtifactsController.prototype.install)).toBeUndefined();
    });
  });

  // The gates are type-level and the receiver checks only that the key's owner
  // is a server admin, so a key scoped to one plugin reaches these routes for
  // any plugin's artifact. The update block describes the installed plugin,
  // so it waits on that plugin's manage ceiling, as staging does (#1096).
  describe("the update block under the artifact plugin's manage ceiling (#1096)", () => {
    const routes = [
      {
        route: 'POST /plugins/artifacts',
        call: () => controller.post({ url: 'https://example.test/x.tgz', sha256: SHA }),
        received: () => receiver.receiveByLink,
      },
      { route: 'GET /plugins/artifacts/:sha256', call: () => controller.read(SHA), received: () => receiver.read },
    ];

    it.each(routes)('$route withholds the block for a plugin outside the ceiling', async ({ call, received }) => {
      const installed = receipt('installed');
      installed.update = UPDATE;
      received().mockResolvedValue(installed);
      inventory.existsUnderCeiling.mockResolvedValue(false);

      const result = await firstValueFrom(call());

      // Null, as for a slug nobody installed, so a key cannot tell them apart.
      expect(result.update).toBeNull();
      expect(result.artifact.sha256).toBe(SHA);
    });

    // The override is the installed plugin's state, as the block is: hidden
    // with it, the mode is worked out as for a plugin with none (#197).
    it.each(routes)(
      "$route withholds the installed plugin's execution mode override with the block (#197)",
      async ({ call, received }) => {
        const installed = receipt('installed');
        installed.update = UPDATE;
        installed.installedPlugin.executionModeOverride = PluginExecutionMode.InProcess;
        installed.assessment.validated.manifest = { ...manifest, category: 'data-gateway' };
        received().mockResolvedValue(installed);
        inventory.existsUnderCeiling.mockResolvedValue(false);

        const result = await firstValueFrom(call());

        expect(result.executionMode).toEqual({
          effective: PluginExecutionMode.SeparateProcess,
          requested: null,
          override: null,
        });
      },
    );

    // The receiver reads the update and the installed plugin apart, so a
    // reinstall and an override between the two reads arrive as an override
    // with no block. The override is still the plugin's state (#197).
    it.each(routes)(
      '$route withholds an override that arrives with no update block outside the ceiling (#197)',
      async ({ call, received }) => {
        const installed = receipt('installed');
        installed.installedPlugin.executionModeOverride = PluginExecutionMode.InProcess;
        installed.assessment.validated.manifest = { ...manifest, category: 'data-gateway' };
        received().mockResolvedValue(installed);
        inventory.existsUnderCeiling.mockResolvedValue(false);

        const result = await firstValueFrom(call());

        expect(inventory.existsUnderCeiling).toHaveBeenCalledTimes(1);
        expect(result.update).toBeNull();
        expect(result.executionMode).toEqual({
          effective: PluginExecutionMode.SeparateProcess,
          requested: null,
          override: null,
        });
      },
    );

    it.each(routes)(
      '$route presents an override that arrives with no update block under the ceiling (#197)',
      async ({ call, received }) => {
        const installed = receipt('installed');
        installed.installedPlugin.executionModeOverride = PluginExecutionMode.InProcess;
        installed.assessment.validated.manifest = { ...manifest, category: 'data-gateway' };
        received().mockResolvedValue(installed);

        const result = await firstValueFrom(call());

        expect(result.executionMode).toEqual({
          effective: PluginExecutionMode.InProcess,
          requested: null,
          override: PluginExecutionMode.InProcess,
        });
      },
    );

    // Where the installed version came from is the plugin's state too, so it is
    // withheld with the block, even when there is no block and no override to
    // withhold (#1101).
    it.each(routes)(
      "$route withholds the installed plugin's registry outside the ceiling (#1101)",
      async ({ call, received }) => {
        const installed = receipt('installed');
        installed.installedPlugin.registrySlug = 'a';
        installed.installedPlugin.registryChanged = true;
        received().mockResolvedValue(installed);
        inventory.existsUnderCeiling.mockResolvedValue(false);

        const result = await firstValueFrom(call());

        expect(inventory.existsUnderCeiling).toHaveBeenCalledTimes(1);
        expect(result.installedPlugin).toEqual({
          state: 'installed',
          version: '1.0.0',
          registrySlug: null,
          registryChanged: false,
        });
      },
    );

    it.each(routes)(
      "$route presents the installed plugin's registry under the ceiling (#1101)",
      async ({ call, received }) => {
        const installed = receipt('installed');
        installed.installedPlugin.registrySlug = 'a';
        installed.installedPlugin.registryChanged = true;
        received().mockResolvedValue(installed);

        const result = await firstValueFrom(call());

        expect(result.installedPlugin).toEqual({
          state: 'installed',
          version: '1.0.0',
          registrySlug: 'a',
          registryChanged: true,
        });
      },
    );

    it.each(routes)('$route presents the block for a plugin under the ceiling', async ({ call, received }) => {
      const installed = receipt('installed');
      installed.update = UPDATE;
      received().mockResolvedValue(installed);

      const result = await firstValueFrom(call());

      expect(result.update?.activeVersion).toBe('1.0.0');
    });

    it.each(routes)(
      "$route composes the manage ceiling with the artifact's slug as its scope",
      async ({ call, received }) => {
        const installed = receipt('installed');
        installed.update = UPDATE;
        received().mockResolvedValue(installed);
        const compose = jest.spyOn(scopeComposer, 'compose');
        abilityService.getCurrentResourceConditions.mockReturnValue([{ id: 'p-1' }]);

        await firstValueFrom(call());
        const [slug, ceiling] = inventory.existsUnderCeiling.mock.calls[0] ?? [];

        expect(slug).toBe('acme.demo-sink');
        expect(ceiling?.({ slug: 'acme.demo-sink' })).toEqual({ slug: 'acme.demo-sink', AND: [{ id: 'p-1' }] });
        expect(compose).toHaveBeenCalledWith(ResourceType.Plugin, Action.manage, { slug: 'acme.demo-sink' });
      },
    );
  });

  describe('policy gates', () => {
    const policiesFor = (handler: string) =>
      Reflect.getMetadata(CHECK_POLICIES_KEY, PluginArtifactsController.prototype[handler as never]) as
        Array<(ability: AppAbility) => boolean> | undefined;

    it.each(['post', 'read', 'recheckAdvisories', 'install'] as const)('%s needs manage:plugin (#1094)', (handler) => {
      const policies = policiesFor(handler);
      const can = jest.fn().mockReturnValue(true);

      expect(policies).toHaveLength(1);
      expect(policies?.[0]({ can } as unknown as AppAbility)).toBe(true);
      expect(can.mock.calls).toEqual([[Action.manage, ResourceType.Plugin]]);
    });

    // PoliciesGuard is not global, so the class-level guard is what makes the
    // route policies above count at all.
    it('attaches PoliciesGuard at the class level, so the policies are evaluated (#1094)', () => {
      expect(Reflect.getMetadata('__guards__', PluginArtifactsController)).toContain(PoliciesGuard);
    });

    it('every route carries a gate, so a new one cannot ship ungated (#1094)', () => {
      const routes = Object.getOwnPropertyNames(PluginArtifactsController.prototype).filter(
        (name) =>
          name !== 'constructor' &&
          Reflect.getMetadata('path', PluginArtifactsController.prototype[name as never]) !== undefined,
      );

      expect(routes.sort()).toEqual(['install', 'post', 'read', 'recheckAdvisories']);
      expect(routes.filter((name) => policiesFor(name) === undefined)).toEqual([]);
    });
  });
});
