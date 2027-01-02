import { MutationEvent } from '@bge/actor-context';
import { PluginReleaseChannel } from '@bge/database';
import type { StaticAnalysisFinding } from '@boardgamesempire/plugin-analysis';
import { PluginEvent, buildPluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import type {
  AdvisoryCheckRecord,
  GrantedPermissionRecord,
  PluginInstallAuditContext,
  PluginProvenance,
} from './plugin.events';
import {
  HouseholdPluginConfigUpdatedEvent,
  HouseholdPluginReconsentRequestedEvent,
  HouseholdPluginUpdatedEvent,
  PluginConfigUpdatedEvent,
  PluginInstalledEvent,
  PluginUninstalledEvent,
  PluginUpdateCheckCompletedEvent,
  UserPluginConfigUpdatedEvent,
  UserPluginReconsentRequestedEvent,
  UserPluginUpdatedEvent,
} from './plugin.events';

const initiatedAt = new Date('2026-07-22T10:00:00.000Z');

const provenance: PluginProvenance = {
  sha256: buildPluginArtifactSha256('a'),
  url: 'https://plugins.example.com/acme.demo-sink-1.2.0.tgz',
  registrySlug: 'bge-official',
};

const grantedPermissions: readonly GrantedPermissionRecord[] = [
  {
    slug: 'plugin|acme.demo-sink|manage:digest',
    required: true,
    consentScope: 'server',
    reason: 'Stores and manages the digest configuration.',
  },
];

const advisoryCheck: AdvisoryCheckRecord = {
  acknowledgedPackages: ['left-pad'],
  checkedAt: '2026-07-22T09:00:00.000Z',
  failure: null,
  findings: [
    {
      advisoryUrl: 'https://github.com/advisories/GHSA-xxxx',
      packageName: 'left-pad',
      severity: 'high',
      title: 'Padding runs without end',
      version: '1.0.0',
    },
  ],
  outcome: 'Checked',
  skipConfirmed: false,
  upstreamStatus: null,
};

const staticAnalysis: readonly StaticAnalysisFinding[] = [
  { file: 'index.js', kind: 'esm-import', specifier: 'node:fs', severity: 'warning', scanScope: 'default' },
];

describe('plugin lifecycle events', () => {
  describe('PluginInstalledEvent', () => {
    const event = new PluginInstalledEvent(
      {
        id: 'plg_1',
        slug: 'acme.demo-sink',
        version: '1.2.0',
        category: 'FeedbackSink',
        scope: 'Server',
        enabled: false,
      },
      {
        provenance,
        grantedPermissions,
        advisoryCheck,
        staticAnalysis,
        acknowledgedForbiddenImports: ['axios'],
        actId: 'act_1',
      },
      initiatedAt,
    );

    it('is a create-shaped MutationEvent on the Plugin subject', () => {
      expect(event).toBeInstanceOf(MutationEvent);
      expect(event.action).toBe('create');
      expect(event.subject).toBe('Plugin');
      expect(event.subjectId).toBe('plg_1');
      expect(PluginInstalledEvent.eventName).toBe(PluginEvent.Installed);
    });

    it('carries provenance, grants, and findings as context (off the snapshots)', () => {
      expect(event.provenance).toEqual(provenance);
      expect(event.grantedPermissions).toEqual(grantedPermissions);
      expect(event.advisoryCheck).toEqual(advisoryCheck);
      expect(event.staticAnalysis).toEqual(staticAnalysis);
      expect(event.after).not.toHaveProperty('provenance');
    });

    it('records the forbidden imports the installing admin accepted (#59)', () => {
      expect(event.acknowledgedForbiddenImports).toEqual(['axios']);
    });

    it('names the InstallAccept consent act the install recorded (#1336)', () => {
      expect(event.actId).toBe('act_1');
    });

    it('flattens the context object onto the event — consumers read fields, not a nested bag', () => {
      const context: PluginInstallAuditContext = {
        provenance,
        grantedPermissions,
        advisoryCheck: null,
        staticAnalysis: [],
        acknowledgedForbiddenImports: [],
        actId: 'act_2',
      };
      const clean = new PluginInstalledEvent(
        {
          id: 'plg_2',
          slug: 'clean-sink',
          version: '2.0.0',
          category: 'FeedbackSink',
          scope: 'Server',
          enabled: false,
        },
        context,
        initiatedAt,
      );

      expect(clean).not.toHaveProperty('context');
      expect(clean.advisoryCheck).toBeNull();
      expect(clean.acknowledgedForbiddenImports).toEqual([]);
    });

    it('locks initiatedAt and stamps occurredAt at construction', () => {
      expect(event.initiatedAt).toBe(initiatedAt);
      expect(event.occurredAt.getTime()).toBeGreaterThanOrEqual(initiatedAt.getTime());
    });
  });

  describe('PluginUninstalledEvent', () => {
    it('is delete-shaped and takes its subjectId from the before snapshot', () => {
      const event = new PluginUninstalledEvent(
        { id: 'plg_1', slug: 'acme.demo-sink', version: '1.2.0' },
        [],
        initiatedAt,
      );

      expect(event.action).toBe('delete');
      expect(event.subjectId).toBe('plg_1');
      expect(PluginUninstalledEvent.eventName).toBe(PluginEvent.Uninstalled);
    });

    it('carries the affected-unit coordinates as context — the announcement seam, off the row snapshot', () => {
      const event = new PluginUninstalledEvent(
        { id: 'plg_1', slug: 'acme.demo-sink', version: '1.2.0' },
        [
          { scopeType: 'Household', householdId: 'hh_1' },
          { scopeType: 'User', userId: 'usr_1' },
        ],
        initiatedAt,
      );

      expect(event.affectedUnits).toEqual([
        { scopeType: 'Household', householdId: 'hh_1' },
        { scopeType: 'User', userId: 'usr_1' },
      ]);
      expect(event.before).not.toHaveProperty('affectedUnits');
    });
  });

  describe('config updates share one routing key across three subjects', () => {
    it('server-scope, household-scope and user-scope config events use PluginEvent.ConfigUpdated with distinct subjects (#228)', () => {
      const serverEvent = new PluginConfigUpdatedEvent(
        { id: 'plg_1', slug: 'acme.demo-sink', config: { retries: 1 }, secrets: {} },
        { id: 'plg_1', slug: 'acme.demo-sink', config: { retries: 2 }, secrets: {} },
        initiatedAt,
      );
      const householdEvent = new HouseholdPluginConfigUpdatedEvent(
        { id: 'hp_1', householdId: 'hh_1', pluginId: 'plg_1', config: {}, secrets: {} },
        { id: 'hp_1', householdId: 'hh_1', pluginId: 'plg_1', config: { digestDay: 'monday' }, secrets: {} },
        initiatedAt,
      );

      expect(PluginConfigUpdatedEvent.eventName).toBe(PluginEvent.ConfigUpdated);
      expect(HouseholdPluginConfigUpdatedEvent.eventName).toBe(PluginEvent.ConfigUpdated);
      expect(serverEvent.subject).toBe('Plugin');
      expect(householdEvent.subject).toBe('HouseholdPlugin');
      expect(householdEvent.subjectId).toBe('hp_1');

      const userEvent = new UserPluginConfigUpdatedEvent(
        { id: 'up_1', userId: 'u_1', pluginId: 'plg_1', config: {}, secrets: {} },
        { id: 'up_1', userId: 'u_1', pluginId: 'plg_1', config: { digestDay: 'monday' }, secrets: {} },
        initiatedAt,
      );

      expect(UserPluginConfigUpdatedEvent.eventName).toBe(PluginEvent.ConfigUpdated);
      expect(userEvent.subject).toBe('UserPlugin');
      expect(userEvent.subjectId).toBe('up_1');
    });
  });

  describe('PluginUpdateCheckCompletedEvent', () => {
    it('carries updateAvailable as context over the persisted check columns', () => {
      const event = new PluginUpdateCheckCompletedEvent(
        {
          id: 'plg_1',
          slug: 'acme.demo-sink',
          lastUpdateCheckAt: null,
          latestKnownVersion: null,
          latestKnownChannel: null,
          securityAdvisory: null,
          knownAdvisories: [],
        },
        {
          id: 'plg_1',
          slug: 'acme.demo-sink',
          lastUpdateCheckAt: new Date('2026-07-22T11:00:00.000Z'),
          latestKnownVersion: '1.3.0',
          latestKnownChannel: PluginReleaseChannel.Stable,
          securityAdvisory: null,
          knownAdvisories: [],
        },
        true,
        initiatedAt,
      );

      expect(event.updateAvailable).toBe(true);
      expect(event.action).toBe('update');
      expect(event.after.latestKnownVersion).toBe('1.3.0');
    });
  });

  describe('HouseholdPluginReconsentRequestedEvent', () => {
    it('announces the outstanding slugs and manifest version with an unchanged row (#1149)', () => {
      const unit = { id: 'hp_1', householdId: 'hh_1', pluginId: 'plg_1', enabled: true };
      const event = new HouseholdPluginReconsentRequestedEvent(
        unit,
        ['plugin|acme.demo-sink|update:calendar', 'calendar:read'],
        { manifestVersion: '1.3.0', pluginSlug: 'acme.demo-sink' },
        initiatedAt,
      );

      expect(event.outstandingPermissionSlugs).toEqual(['plugin|acme.demo-sink|update:calendar', 'calendar:read']);
      expect(event.manifestVersion).toBe('1.3.0');
      expect(event.pluginSlug).toBe('acme.demo-sink');
      expect(event.subject).toBe('HouseholdPlugin');
      expect(event.subjectId).toBe('hp_1');
      expect(event.action).toBe('update');
      expect(event.before).toBe(event.after);
      expect(HouseholdPluginReconsentRequestedEvent.eventName).toBe(PluginEvent.ReconsentRequested);
    });
  });

  describe('UserPluginReconsentRequestedEvent', () => {
    it('shares the ReconsentRequested routing key and disambiguates on subject (#1149)', () => {
      const unit = { id: 'up_1', userId: 'user_1', pluginId: 'plg_1', enabled: true };
      const event = new UserPluginReconsentRequestedEvent(
        unit,
        ['read:user_digest'],
        { manifestVersion: '1.3.0', pluginSlug: 'acme.demo-sink' },
        initiatedAt,
      );

      expect(event.outstandingPermissionSlugs).toEqual(['read:user_digest']);
      expect(event.manifestVersion).toBe('1.3.0');
      expect(event.pluginSlug).toBe('acme.demo-sink');
      expect(event.subject).toBe('UserPlugin');
      expect(event.subjectId).toBe('up_1');
      expect(event.before).toBe(event.after);
      expect(UserPluginReconsentRequestedEvent.eventName).toBe(PluginEvent.ReconsentRequested);
    });
  });

  describe('HouseholdPluginUpdatedEvent', () => {
    it('announces the activated manifest version with an unchanged row (#1153)', () => {
      const unit = { id: 'hp_1', householdId: 'hh_1', pluginId: 'plg_1', enabled: true };
      const event = new HouseholdPluginUpdatedEvent(
        unit,
        { manifestVersion: '1.3.0', pluginSlug: 'acme.demo-sink' },
        initiatedAt,
      );

      expect(event.manifestVersion).toBe('1.3.0');
      expect(event.pluginSlug).toBe('acme.demo-sink');
      expect(event.subject).toBe('HouseholdPlugin');
      expect(event.subjectId).toBe('hp_1');
      expect(event.action).toBe('update');
      expect(event.before).toBe(event.after);
      expect(HouseholdPluginUpdatedEvent.eventName).toBe(PluginEvent.Updated);
    });
  });

  describe('UserPluginUpdatedEvent', () => {
    it('shares the Updated routing key and disambiguates on subject (#1153)', () => {
      const unit = { id: 'up_1', userId: 'user_1', pluginId: 'plg_1', enabled: true };
      const event = new UserPluginUpdatedEvent(
        unit,
        { manifestVersion: '1.3.0', pluginSlug: 'acme.demo-sink' },
        initiatedAt,
      );

      expect(event.manifestVersion).toBe('1.3.0');
      expect(event.pluginSlug).toBe('acme.demo-sink');
      expect(event.subject).toBe('UserPlugin');
      expect(event.subjectId).toBe('up_1');
      expect(event.before).toBe(event.after);
      expect(UserPluginUpdatedEvent.eventName).toBe(PluginEvent.Updated);
    });
  });

  describe('base invariants', () => {
    it('rejects construction with both snapshots null (inherited MutationEvent guard)', () => {
      type Snapshot = ConstructorParameters<typeof PluginConfigUpdatedEvent>[0];

      expect(
        () => new PluginConfigUpdatedEvent(null as unknown as Snapshot, null as unknown as Snapshot, initiatedAt),
      ).toThrow(TypeError);
    });
  });
});
