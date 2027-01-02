import { PluginGrantStatus, PluginLifecycleEventType, Prisma, RiskLevel } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { pollUntil } from '@bge/testing-e2e/poll';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';
import request from 'supertest';
import { restoreShippedCatalog } from '../permission-catalog/shipped-catalog';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { ConsentActUnit } from './consent-act-fixtures';
import {
  readConsentSurface,
  sendSwitchOn,
  shownServerRisks,
  switchOnBody,
  unitPluginsPath,
} from './consent-act-fixtures';
import type { BuiltArtifact } from './plugin-artifact-fixtures';
import {
  artifactRoutes,
  ARTIFACTS_PATH,
  buildArtifact,
  DEV_ONLY_LOCKFILE,
  exists,
  freshPluginSlug,
  pluginsRoot,
  UNREADABLE_LOCKFILE,
} from './plugin-artifact-fixtures';

/**
 * The install ingress end to end (#1094): a plugin artifact posted by upload,
 * read back, and installed through the real api, with the plugins root the
 * harness gave it. The by-link success path is the receiver's unit test: the
 * outbound HTTP policy the harness runs keeps loopback blocked, so no address
 * a spec controls is reachable, and what the api does with a link it may not
 * fetch is the refusal pinned below.
 */
describe('plugin install ingress (#1094)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const { upload, readBack, recheck, install } = artifactRoutes(baseUrl);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  /** Where the api puts an upload while it arrives: empty once the request has ended. */
  const incoming = (): Promise<string[]> =>
    readdir(join(pluginsRoot(), '.incoming')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [];
      }

      throw error;
    });

  it('uploads an artifact, reads it back, and installs it (#1094)', async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();

    const posted = await upload(admin, artifact).expect(200);

    expect(posted.body.artifact).toMatchObject({ sha256: artifact.sha256, slug: artifact.slug, url: null });
    expect(posted.body.forbiddenImportsToAccept).toEqual([]);
    expect(await db.client.pluginArtifact.findUnique({ where: { sha256: artifact.sha256 } })).not.toBeNull();
    expect(await incoming()).toEqual([]);

    const read = await readBack(admin, artifact.sha256).expect(200);

    expect(read.body).toEqual(posted.body);

    const installed = await install(admin, { sha256: artifact.sha256 }).expect(201);

    expect(installed.body.plugin.slug).toBe(artifact.slug);
    expect(await db.client.pluginArtifact.findUnique({ where: { sha256: artifact.sha256 } })).toBeNull();
    expect(await exists(join(pluginsRoot(), artifact.slug, artifact.sha256))).toBe(true);

    // The one plugin, not the list: the list pages by slug, and earlier specs leave rows behind.
    const inventory = await request(baseUrl).get(`/api/plugins/${artifact.slug}`).set(admin.headers).expect(200);

    expect(inventory.body.plugin).toMatchObject({ slug: artifact.slug, version: '1.2.0' });
    // The row is gone, so the read answers what it does for a checksum nobody posted.
    await readBack(admin, artifact.sha256).expect(404);

    // A retry after a lost response is already at its target: the same answer,
    // with nothing installed again (ADR-0002).
    const replayed = await install(admin, { sha256: artifact.sha256 }).expect(201);

    expect(replayed.body.plugin).toEqual(installed.body.plugin);
  });

  // A plugin's own name is unique only among its author's plugins, so two
  // authors may both use one: each plugin has its own row, directory and
  // permissions.
  it("runs two authors' plugins that share a name, and uninstalling one leaves the other (#1102)", async () => {
    const admin = await actors.admin();
    const name = `shared-${randomBytes(6).toString('hex')}`;
    const alice = await buildArtifact({ slug: `alice.${name}` });
    const bob = await buildArtifact({ slug: `bob.${name}` });
    const readPlugin = (slug: string) => request(baseUrl).get(`/api/plugins/${slug}`).set(admin.headers);

    /** The canonical slugs of the permissions either plugin declares, as the catalog holds them. */
    const declaredPermissions = async (): Promise<string[]> => {
      const rows = await db.client.pluginPermission.findMany({
        where: { plugin: { slug: { in: [alice.slug, bob.slug] } } },
        orderBy: { slug: 'asc' },
      });

      return rows.map((row) => row.slug);
    };

    for (const artifact of [alice, bob]) {
      await upload(admin, artifact).expect(200);
      await install(admin, { sha256: artifact.sha256 }).expect(201);
    }

    for (const artifact of [alice, bob]) {
      const read = await readPlugin(artifact.slug).expect(200);

      expect(read.body.plugin).toMatchObject({ slug: artifact.slug, provenance: { sha256: artifact.sha256 } });
    }

    expect(await declaredPermissions()).toEqual([
      `plugin|alice.${name}|manage:digest`,
      `plugin|bob.${name}|manage:digest`,
    ]);

    await request(baseUrl).post(`/api/plugins/${alice.slug}/uninstall`).set(admin.headers).send({}).expect(200);

    await readPlugin(alice.slug).expect(410);
    const kept = await readPlugin(bob.slug).expect(200);

    expect(kept.body.plugin).toMatchObject({ slug: bob.slug, provenance: { sha256: bob.sha256 } });
    expect(await declaredPermissions()).toEqual([`plugin|bob.${name}|manage:digest`]);
    expect(await exists(join(pluginsRoot(), bob.slug, bob.sha256))).toBe(true);

    // One version of each plugin per server, as ever: a second of Bob's is an update, not an install.
    const nextOfBob = await buildArtifact({ slug: bob.slug, manifest: { version: '1.3.0' } });
    await upload(admin, nextOfBob).expect(200);

    const refused = await install(admin, { sha256: nextOfBob.sha256 });

    expectErrorEnvelope(refused, { status: 409, code: 'PLUGIN_INSTALL_CONFLICT' });
    expect(refused.body.slug).toBe(bob.slug);
  });

  it('an install records one InstallAccept consent act that every server-scope consent decision names (#1336)', async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();

    await upload(admin, artifact).expect(200);
    await install(admin, { sha256: artifact.sha256 }).expect(201);

    const plugin = await db.client.plugin.findUniqueOrThrow({ where: { slug: artifact.slug } });
    const acts = await db.client.pluginConsentAct.findMany({ where: { pluginId: plugin.id } });

    expect(acts).toEqual([
      expect.objectContaining({
        pluginSlug: artifact.slug,
        kind: 'InstallAccept',
        scopeType: 'Server',
        manifestVersion: '1.2.0',
        manifestSha256: artifact.sha256,
        decidedById: admin.user.id,
      }),
    ]);

    const decisions = await db.client.pluginGrant.findMany({ where: { pluginId: plugin.id } });

    // The artifact requests `manage:digest` of the server, so there is one to name the act.
    expect(decisions).toHaveLength(1);
    expect(decisions.map((decision) => decision.actId)).toEqual([acts[0]?.id]);

    // A retry installs nothing, so it records no second act (ADR-0002).
    await install(admin, { sha256: artifact.sha256 }).expect(201);

    expect(await db.client.pluginConsentAct.count({ where: { pluginId: plugin.id } })).toBe(1);
  });

  // Installing stamps today's risk on every server-scope permission it grants
  // and records it as shown, so a risk that changed after the read refuses it.
  it('refuses with 409 an install whose read showed a risk the Owner has since changed, and installs nothing (#1336)', async () => {
    const admin = await actors.admin();
    const catalogOwner = await actors.owner();
    // A core permission, so the Owner can change its risk; the declared
    // manage:digest is locked Low.
    const POLICY_READ = 'read:safe_http_policy';
    const artifact = await buildArtifact({
      extraChecks: [
        {
          slug: POLICY_READ,
          required: false,
          reason: { en: 'Inspects the outbound policy before scheduling digest delivery.' },
          consentScope: 'server',
        },
      ],
    });

    const posted = await upload(admin, artifact).expect(200);
    // The one locale the read was rendered in, which the install may send back (#1301).
    expect(posted.body.locale).toBe('en');
    const shownRisks = shownServerRisks(posted.body.checks);
    const shown = shownRisks.find((risk) => risk.permissionSlug === POLICY_READ)?.riskLevel;
    expect(shown).toBeDefined();
    const changed = shown === RiskLevel.Critical ? RiskLevel.High : RiskLevel.Critical;

    try {
      await request(baseUrl)
        .patch(`/api/permission-catalog/permissions/${POLICY_READ}`)
        .set(catalogOwner.headers)
        .send({ riskLevel: changed })
        .expect(200);

      const refused = await install(admin, { sha256: artifact.sha256, shownRisks }).expect(409);

      expect(refused.body).toMatchObject({
        code: 'PLUGIN_CONSENT_ACT_STALE',
        slug: artifact.slug,
        kind: 'risk',
        staleRisks: [{ permissionSlug: POLICY_READ, shownRiskLevel: shown, currentRiskLevel: changed }],
      });
      expect(await db.client.plugin.findUnique({ where: { slug: artifact.slug } })).toBeNull();
      // The artifact waits, so the server admin can read it again and install.
      await readBack(admin, artifact.sha256).expect(200);
    } finally {
      await restoreShippedCatalog(db.client);
    }
  });

  // The e2e server supports `en` alone, so the install names `en` against an
  // `Accept-Language` the server cannot serve; the controller spec proves a
  // named locale beats the request's own (#1301).
  it("an install stores its act's presentation in the locale it names, and refuses one the server doesn't support (#1301)", async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();
    const installNaming = (locale: string) =>
      install(admin, { sha256: artifact.sha256, locale }).set('Accept-Language', 'de');

    await upload(admin, artifact).expect(200);

    const refused = await installNaming('xx').expect(422);

    expect(refused.body).toMatchObject({ code: 'PLUGIN_CONSENT_ACT_LOCALE', locale: 'xx' });
    expect(await db.client.plugin.findUnique({ where: { slug: artifact.slug } })).toBeNull();
    expect(await db.client.pluginArtifact.findUnique({ where: { sha256: artifact.sha256 } })).not.toBeNull();

    await installNaming('en').expect(201);

    const plugin = await db.client.plugin.findUniqueOrThrow({ where: { slug: artifact.slug } });
    const [act] = await db.client.pluginConsentAct.findMany({ where: { pluginId: plugin.id } });

    expect(act).toMatchObject({ kind: 'InstallAccept' });
    expect((act?.presentation as { locale?: string }).locale).toBe('en');
  });

  it('a reinstall over an uninstalled plugin records a second InstallAccept act, and its decisions name the second (#1336)', async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();

    await upload(admin, artifact).expect(200);
    await install(admin, { sha256: artifact.sha256 }).expect(201);
    await request(baseUrl).post(`/api/plugins/${artifact.slug}/uninstall`).set(admin.headers).send({}).expect(200);

    // A new artifact for the same slug: a reinstall, which keeps the plugin's id.
    const again = await buildArtifact({ slug: artifact.slug, indexJs: 'module.exports = () => ({ again: true });\n' });

    await upload(admin, again).expect(200);
    await install(admin, { sha256: again.sha256 }).expect(201);

    const plugin = await db.client.plugin.findUniqueOrThrow({ where: { slug: artifact.slug } });
    const acts = await db.client.pluginConsentAct.findMany({
      where: { pluginId: plugin.id },
      orderBy: { decidedAt: 'asc' },
    });

    // The append-only record keeps the first install's act through the uninstall.
    expect(acts.map((act) => [act.kind, act.manifestSha256])).toEqual([
      ['InstallAccept', artifact.sha256],
      ['InstallAccept', again.sha256],
    ]);

    const decisions = await db.client.pluginGrant.findMany({ where: { pluginId: plugin.id } });

    expect(decisions).toHaveLength(1);
    expect(decisions.map((decision) => decision.actId)).toEqual([acts[1]?.id]);
  });

  // Uninstall switches every unit enablement off and keeps its configuration,
  // so after a reinstall no unit reads as on for a version nobody switched it
  // on for. Switching on again is a consent act, under the new sha (#1328).
  it('a household switched on before an uninstall reads off after the reinstall, keeps its configuration, and switches on again with a new act under the new sha (#1328)', async () => {
    const admin = await actors.admin();
    const owner = await actors.user();
    const { household } = await actors.householdWithMembers({ owner });
    const householdUnit: ConsentActUnit = { householdId: household.id };
    // Allowlisted public reads, which household and user consent may hold
    // (#591). The household one is required, so each household switch-on
    // answers it; without a user-scope request a user has nothing to switch on.
    const HOUSEHOLD_READ = 'read:game:public';
    const USER_READ = 'read:game_collection:public';
    const checks: PluginManifest['permissions']['checks'] = [
      {
        slug: HOUSEHOLD_READ,
        required: true,
        reason: { en: 'Lists the public games the household digest features.' },
        consentScope: 'household',
      },
      {
        slug: USER_READ,
        required: false,
        reason: { en: 'Shows public collections in each member’s digest.' },
        consentScope: 'user',
      },
    ];
    // Both versions carry one household settings part, which the document
    // fits, so the switch-on after the reinstall is judged on consent alone
    // (#581).
    const config = { webhookUrl: 'https://household.example.test/hook' };
    const householdManifest = {
      scope: 'household',
      config: {
        household: { schema: { type: 'object', properties: { webhookUrl: { type: 'string' } } }, required: false },
      },
    } as const;
    const artifact = await buildArtifact({ extraChecks: checks, manifest: householdManifest });
    const slug = artifact.slug;

    const installAndSwitchOnServer = async (built: BuiltArtifact) => {
      await upload(admin, built).expect(200);
      await install(admin, { sha256: built.sha256 }).expect(201);
      await request(baseUrl).post(`/api/plugins/${slug}/enable`).set(admin.headers).send({}).expect(200);
    };

    const switchOn = async (unit: ConsentActUnit, permissionSlug: string, document?: Record<string, unknown>) => {
      const surface = await readConsentSurface(baseUrl, owner, unit, slug);

      return sendSwitchOn(
        baseUrl,
        owner,
        unit,
        slug,
        switchOnBody(surface, { [permissionSlug]: PluginGrantStatus.Granted }, document),
      ).expect(200);
    };

    /** The unit's state as the owner's plugin read reports it: the household's list, or their own. */
    const unitState = async (unit: ConsentActUnit): Promise<string | undefined> => {
      const listed = await request(baseUrl)
        .get(`${unitPluginsPath(unit)}?limit=100`)
        .set(owner.headers)
        .expect(200);

      return listed.body.plugins.find((entry: { slug: string }) => entry.slug === slug)?.unit?.state;
    };

    await installAndSwitchOnServer(artifact);
    await switchOn(householdUnit, HOUSEHOLD_READ, config);
    await switchOn('me', USER_READ);

    expect(await unitState(householdUnit)).toBe('on');
    expect(await unitState('me')).toBe('on');

    await request(baseUrl).post(`/api/plugins/${slug}/uninstall`).set(admin.headers).send({}).expect(200);

    const again = await buildArtifact({
      slug,
      indexJs: 'module.exports = () => ({ again: true });\n',
      extraChecks: checks,
      manifest: householdManifest,
    });

    await installAndSwitchOnServer(again);

    expect(await unitState(householdUnit)).toBe('off');
    expect(await unitState('me')).toBe('off');

    const plugin = await db.client.plugin.findUniqueOrThrow({ where: { slug } });

    expect(
      await db.client.householdPlugin.findUnique({
        where: { householdId_pluginId: { householdId: household.id, pluginId: plugin.id } },
      }),
    ).toMatchObject({ enabled: false, config });

    // No document supplied: the retained one is judged and kept.
    const householdOn = await switchOn(householdUnit, HOUSEHOLD_READ);

    expect(householdOn.body.unit).toMatchObject({ enabled: true, config });

    await switchOn('me', USER_READ);

    expect(await unitState(householdUnit)).toBe('on');
    expect(await unitState('me')).toBe('on');

    const switchOns = await db.client.pluginConsentAct.findMany({
      where: { pluginId: plugin.id, kind: 'SwitchOn', manifestSha256: again.sha256 },
    });

    expect(switchOns.map((act) => act.scopeType).sort()).toEqual(['Household', 'User']);
    expect(switchOns.every((act) => act.decidedById === owner.user.id)).toBe(true);
  });

  it('a checksum mismatch by upload keeps nothing (#1094)', async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();

    const refused = await upload(admin, artifact, 'f'.repeat(64)).expect(422);

    expect(refused.body.code).toBe('PLUGIN_ARTIFACT_CHECKSUM_MISMATCH');
    expect(await exists(join(pluginsRoot(), artifact.slug))).toBe(false);
    expect(await db.client.pluginArtifact.count({ where: { slug: artifact.slug } })).toBe(0);
    expect(await incoming()).toEqual([]);
  });

  // A feedback-sink plugin's category can't run in a separate process, so a
  // manifest that asks for one is refused with its other issues rather than
  // accepted and quietly run in-process (#579, #197).
  it("refuses a manifest that asks for a separate process in a category that can't run apart, with EXECUTION_MODE_UNSUPPORTED, and keeps no artifact row (#579)", async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact({ manifest: { executionMode: 'separate-process' } });

    const refused = await upload(admin, artifact);

    expectErrorEnvelope(refused, { status: 422, code: 'PLUGIN_INSTALL_MANIFEST' });
    expect(refused.body.slug).toBe(artifact.slug);
    expect(refused.body.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'EXECUTION_MODE_UNSUPPORTED',
          path: 'executionMode',
          message: "This plugin asks to run in its own process, and plugins of its kind can't run that way yet.",
        }),
      ]),
    );
    expect(refused.text).not.toContain('__i18nMessage');
    expect(await db.client.pluginArtifact.count({ where: { slug: artifact.slug } })).toBe(0);
    // Nothing waits under the checksum, so the install route has nothing to install.
    await install(admin, { sha256: artifact.sha256 }).expect(404);
    expect(await db.client.plugin.count({ where: { slug: artifact.slug } })).toBe(0);
  });

  // A data-gateway plugin can run in a separate process, so the request is
  // accepted, and the plugin runs there with no override: the reading says
  // so, worked out when read and never stored (#197).
  it('accepts a data-gateway manifest that asks for a separate process, and reads it as running there (#197)', async () => {
    const admin = await actors.admin();
    const slug = freshPluginSlug('dg-apart');
    const artifact = await buildArtifact({
      slug,
      manifest: { category: 'data-gateway', executionMode: 'separate-process', displayName: { en: `Apart ${slug}` } },
    });

    await upload(admin, artifact).expect(200);
    await install(admin, { sha256: artifact.sha256 }).expect(201);

    const detail = await request(baseUrl).get(`/api/plugins/${slug}`).set(admin.headers).expect(200);

    expect(detail.body.plugin.executionMode).toEqual({
      effective: 'SeparateProcess',
      requested: 'SeparateProcess',
      override: null,
    });
    expect((await db.client.plugin.findUniqueOrThrow({ where: { slug } })).executionModeOverride).toBeNull();
  });

  it("a body cut off before its closing boundary is a coded 400 with none of the parser's text, and keeps nothing (#1174)", async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();
    const cutOff = Buffer.concat([
      Buffer.from(
        `--BGE\r\nContent-Disposition: form-data; name="sha256"\r\n\r\n${artifact.sha256}\r\n` +
          '--BGE\r\nContent-Disposition: form-data; name="file"; filename="a.tgz"\r\n\r\n',
      ),
      artifact.bytes,
    ]);

    const refused = await request(baseUrl)
      .post(ARTIFACTS_PATH)
      .set(admin.headers)
      .set('content-type', 'multipart/form-data; boundary=BGE')
      .send(cutOff);

    expectErrorEnvelope(refused, { status: 400, code: 'PLUGIN_ARTIFACT_UPLOAD_INVALID' });
    expect(refused.text).not.toContain('Unexpected end of form');
    expect(await db.client.pluginArtifact.findUnique({ where: { sha256: artifact.sha256 } })).toBeNull();
    // Multer can answer before the storage has removed its partial file.
    await pollUntil(async () => ((await incoming()).length === 0 ? true : undefined), {
      description: '.incoming to be empty',
    });
  });

  it('a raw DatabaseService import must be accepted per specifier (#1094)', async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact({
      indexJs: "const { DatabaseService } = require('@bge/database');\nmodule.exports = DatabaseService;\n",
    });

    const posted = await upload(admin, artifact).expect(200);

    expect(posted.body.forbiddenImportsToAccept).toEqual(['@bge/database']);

    const challenged = await install(admin, { sha256: artifact.sha256 }).expect(409);

    expect(challenged.body.code).toBe('PLUGIN_INSTALL_STATIC_ANALYSIS');
    // The challenge keeps the artifact waiting, so the server admin can answer it.
    await readBack(admin, artifact.sha256).expect(200);

    const installed = await install(admin, {
      sha256: artifact.sha256,
      acknowledgeForbiddenImports: ['@bge/database'],
    }).expect(201);

    expect(installed.body.plugin.slug).toBe(artifact.slug);
  });

  it('a link to a loopback address is refused (#1094)', async () => {
    const admin = await actors.admin();

    const refused = await request(baseUrl)
      .post(ARTIFACTS_PATH)
      .set(admin.headers)
      .send({ url: 'http://127.0.0.1:9/plugin.tgz', sha256: 'a'.repeat(64) })
      .expect(422);

    expect(refused.body.code).toBe('PLUGIN_ARTIFACT_LINK_REFUSED');
    expect(refused.body.reason).toBe('blocked-by-policy');
  });

  describe('the advisory check (#1095)', () => {
    /** The payload of the plugin's `Installed` row, which the listener writes after the response. */
    const installedPayload = async (slug: string) => {
      const { id: pluginId } = await db.client.plugin.findUniqueOrThrow({ where: { slug } });
      const row = await pollUntil(
        async () =>
          (await db.client.pluginLifecycleEvent.findFirst({
            where: { pluginId, event: PluginLifecycleEventType.Installed },
          })) ?? undefined,
        { description: `the Installed lifecycle row for '${slug}'`, timeoutMs: 5_000 },
      );

      return row.payload;
    };

    it('is skipped for an artifact with no lockfile, which installs with nothing to confirm (#1095)', async () => {
      const admin = await actors.admin();
      const artifact = await buildArtifact();

      const posted = await upload(admin, artifact).expect(200);

      expect(posted.body.advisoryCheck).toMatchObject({
        outcome: 'NoLockfile',
        code: 'PLUGIN_ADVISORY_NO_LOCKFILE',
        message: expect.stringContaining('no package-lock.json'),
        failure: null,
        findings: null,
        packagesToReenter: [],
        skipConfirmationRequired: false,
      });

      await install(admin, { sha256: artifact.sha256 }).expect(201);

      expect(await installedPayload(artifact.slug)).toMatchObject({
        advisoryCheck: { outcome: 'NoLockfile', findings: null, skipConfirmed: false, acknowledgedPackages: [] },
      });
    });

    it('has nothing to check in a lockfile of development dependencies only (#1095)', async () => {
      const admin = await actors.admin();
      const artifact = await buildArtifact({ lockfile: DEV_ONLY_LOCKFILE });

      const posted = await upload(admin, artifact).expect(200);

      expect(posted.body.advisoryCheck).toMatchObject({ outcome: 'NothingToCheck', findings: null });

      await install(admin, { sha256: artifact.sha256 }).expect(201);
    });

    it('that failed is shown, and installing needs the skip confirmed (#1095)', async () => {
      const admin = await actors.admin();
      const artifact = await buildArtifact({ lockfile: UNREADABLE_LOCKFILE });

      // A failed check does not fail the post.
      const posted = await upload(admin, artifact).expect(200);

      expect(posted.body.advisoryCheck).toMatchObject({
        outcome: 'Failed',
        failure: 'LockfileUnreadable',
        code: 'PLUGIN_ADVISORY_LOCKFILE_UNREADABLE',
        findings: null,
        skipConfirmationRequired: true,
      });

      const refused = await install(admin, { sha256: artifact.sha256 }).expect(409);

      expectErrorEnvelope(refused, { status: 409, code: 'PLUGIN_ADVISORY_CONFIRMATION' });
      expect(refused.body).toMatchObject({
        slug: artifact.slug,
        problem: 'skip-required',
        message: expect.stringContaining('confirm that you want to go on without it'),
      });
      expect(await db.client.plugin.count({ where: { slug: artifact.slug } })).toBe(0);

      await install(admin, { sha256: artifact.sha256, confirmAdvisorySkip: true }).expect(201);

      expect(await installedPayload(artifact.slug)).toMatchObject({
        advisoryCheck: {
          outcome: 'Failed',
          failure: 'LockfileUnreadable',
          findings: null,
          skipConfirmed: true,
          acknowledgedPackages: [],
        },
      });
    });

    it('that found a critical advisory needs the package retyped (#1095)', async () => {
      const admin = await actors.admin();
      const artifact = await buildArtifact();
      const finding = {
        advisoryUrl: 'https://github.com/advisories/GHSA-xxxx',
        packageName: 'left-pad',
        severity: 'critical',
        title: 'A problem',
        version: '1.3.0',
      };

      await upload(admin, artifact).expect(200);
      // As a check that reached npm would have left the row: no spec may ask npm.
      await db.client.pluginArtifact.update({
        where: { sha256: artifact.sha256 },
        data: { advisoryOutcome: 'Checked', advisoryFindings: [finding] },
      });

      const read = await readBack(admin, artifact.sha256).expect(200);

      expect(read.body.advisoryCheck).toMatchObject({
        code: 'PLUGIN_ADVISORY_CHECKED_FOUND',
        findings: [finding],
        packagesToReenter: ['left-pad'],
      });

      const refused = await install(admin, { sha256: artifact.sha256 }).expect(409);

      expect(refused.body).toMatchObject({
        code: 'PLUGIN_ADVISORY_CONFIRMATION',
        problem: 'packages',
        expectedPackages: ['left-pad'],
        receivedPackages: [],
      });

      await install(admin, { sha256: artifact.sha256, acknowledgeAdvisoryPackages: ['left-pad'] }).expect(201);

      expect(await installedPayload(artifact.slug)).toMatchObject({
        advisoryCheck: {
          outcome: 'Checked',
          findings: [finding],
          skipConfirmed: false,
          acknowledgedPackages: ['left-pad'],
        },
      });
    });

    it('runs again on a waiting artifact, and not on an installed one (#1095)', async () => {
      const admin = await actors.admin();
      const artifact = await buildArtifact();
      const posted = await upload(admin, artifact).expect(200);

      const rechecked = await recheck(admin, artifact.sha256).expect(200);

      expect(rechecked.body.artifact.sha256).toBe(artifact.sha256);
      expect(rechecked.body.advisoryCheck.outcome).toBe('NoLockfile');
      expect(Date.parse(rechecked.body.advisoryCheck.checkedAt)).toBeGreaterThan(
        Date.parse(posted.body.advisoryCheck.checkedAt),
      );

      await install(admin, { sha256: artifact.sha256 }).expect(201);

      const gone = await recheck(admin, artifact.sha256).expect(404);

      expect(gone.body.code).toBe('PLUGIN_ARTIFACT_NOT_FOUND');
    });

    // The rules live in a hand-written migration, which Prisma cannot model,
    // so only a real database can show they are there.
    it.each<[string, string, Prisma.PluginArtifactUpdateInput]>([
      [
        'a failure reason on a check that did not fail',
        'plugin_artifacts_advisory_failure_when_failed',
        { advisoryFailure: 'Timeout' },
      ],
      ['a failed check with no reason', 'plugin_artifacts_advisory_failure_when_failed', { advisoryOutcome: 'Failed' }],
      [
        'a check that did not fail and no time it completed',
        'plugin_artifacts_advisory_completed_at_when_completed',
        { advisoryCompletedAt: null },
      ],
      [
        'a check that asked npm with no findings',
        'plugin_artifacts_advisory_findings_when_checked',
        { advisoryOutcome: 'Checked', advisoryFindings: Prisma.DbNull },
      ],
      [
        'findings on a check that never asked npm',
        'plugin_artifacts_advisory_findings_when_checked',
        { advisoryFindings: [] },
      ],
      [
        'findings that are not a list',
        'plugin_artifacts_advisory_findings_array',
        { advisoryOutcome: 'Checked', advisoryFindings: {} },
      ],
      [
        'findings that are a JSON null',
        'plugin_artifacts_advisory_findings_array',
        { advisoryOutcome: 'Checked', advisoryFindings: Prisma.JsonNull },
      ],
      [
        'a status on a failure that is not an error status',
        'plugin_artifacts_advisory_upstream_status',
        { advisoryOutcome: 'Failed', advisoryFailure: 'Timeout', advisoryUpstreamStatus: 503 },
      ],
      [
        'an error status failure with no status',
        'plugin_artifacts_advisory_upstream_status',
        { advisoryOutcome: 'Failed', advisoryFailure: 'UpstreamStatus' },
      ],
    ])('cannot be stored with %s (#1095)', async (_case, constraint, data) => {
      const admin = await actors.admin();
      const artifact = await buildArtifact();

      await upload(admin, artifact).expect(200);

      const refusal = await db.client.pluginArtifact.update({ where: { sha256: artifact.sha256 }, data }).then(
        () => 'nothing threw: the constraint is missing from the schema',
        (error: unknown) => inspect(error, { depth: null, showHidden: true, getters: true }),
      );

      expect(refusal).toContain(constraint);
    });
  });

  it('each route refuses an actor without manage Plugin (#1094)', async () => {
    const user = await actors.user();
    const artifact = await buildArtifact();

    await upload(user, artifact).expect(403);
    await readBack(user, artifact.sha256).expect(403);
    await recheck(user, artifact.sha256).expect(403);
    await install(user, { sha256: artifact.sha256 }).expect(403);
    expect(await db.client.pluginArtifact.count({ where: { slug: artifact.slug } })).toBe(0);
  });

  it('installing an artifact past its expiry answers not found (#1094)', async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();

    await upload(admin, artifact).expect(200);
    await db.client.pluginArtifact.update({
      where: { sha256: artifact.sha256 },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    const refused = await install(admin, { sha256: artifact.sha256 }).expect(404);

    expect(refused.body.code).toBe('PLUGIN_ARTIFACT_NOT_FOUND');
  });
});
