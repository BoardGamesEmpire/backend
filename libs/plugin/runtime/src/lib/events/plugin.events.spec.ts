import { MutationEvent } from '@bge/actor-context';
import { PluginGrantScope, PluginGrantStatus, RiskLevel } from '@bge/database';
import type { StaticAnalysisFinding } from '@boardgamesempire/plugin-analysis';
import { PluginEvent, buildPluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import type {
  GrantedPermissionRecord,
  NpmAuditFinding,
  PluginInstallAuditContext,
  PluginProvenance,
} from './plugin.events';
import {
  HouseholdPluginConfigUpdatedEvent,
  HouseholdPluginReconsentRequestedEvent,
  HouseholdPluginUpdatedEvent,
  PluginConfigUpdatedEvent,
  PluginDisabledEvent,
  PluginGrantCreatedEvent,
  PluginGrantRejectedEvent,
  PluginGrantRevokedEvent,
  PluginInstalledEvent,
  PluginUninstalledEvent,
  PluginUpdateCheckCompletedEvent,
  UserPluginReconsentRequestedEvent,
  UserPluginUpdatedEvent,
} from './plugin.events';

const initiatedAt = new Date('2026-07-22T10:00:00.000Z');

const provenance: PluginProvenance = {
  sha256: buildPluginArtifactSha256('a'),
  url: 'https://plugins.example.com/demo-sink-1.2.0.tgz',
  registrySlug: 'bge-official',
};

const grantedPermissions: readonly GrantedPermissionRecord[] = [
  {
    slug: 'plugin|demo-sink|manage:digest',
    required: true,
    consentScope: 'server',
    reason: 'Stores and manages the digest configuration.',
  },
];

const auditFindings: readonly NpmAuditFinding[] = [
  { module: 'left-pad', severity: 'high', advisoryUrl: 'https://github.com/advisories/GHSA-xxxx' },
];

const staticAnalysis: readonly StaticAnalysisFinding[] = [
  { file: 'index.js', kind: 'esm-import', specifier: 'node:fs', severity: 'warning', scanScope: 'default' },
];

describe('plugin lifecycle events', () => {
  describe('PluginInstalledEvent', () => {
    const event = new PluginInstalledEvent(
      {
        id: 'plg_1',
        slug: 'demo-sink',
        version: '1.2.0',
        category: 'FeedbackSink',
        scope: 'Server',
        enabled: false,
      },
      {
        provenance,
        grantedPermissions,
        auditFindings,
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
      expect(event.auditFindings).toEqual(auditFindings);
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
        auditFindings: null,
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
      expect(clean.auditFindings).toBeNull();
      expect(clean.acknowledgedForbiddenImports).toEqual([]);
    });

    it('locks initiatedAt and stamps occurredAt at construction', () => {
      expect(event.initiatedAt).toBe(initiatedAt);
      expect(event.occurredAt.getTime()).toBeGreaterThanOrEqual(initiatedAt.getTime());
    });
  });

  describe('PluginUninstalledEvent', () => {
    it('is delete-shaped and takes its subjectId from the before snapshot', () => {
      const event = new PluginUninstalledEvent({ id: 'plg_1', slug: 'demo-sink', version: '1.2.0' }, [], initiatedAt);

      expect(event.action).toBe('delete');
      expect(event.subjectId).toBe('plg_1');
      expect(PluginUninstalledEvent.eventName).toBe(PluginEvent.Uninstalled);
    });

    it('carries the affected-unit coordinates as context — the announcement seam, off the row snapshot', () => {
      const event = new PluginUninstalledEvent(
        { id: 'plg_1', slug: 'demo-sink', version: '1.2.0' },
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

  describe('enable/disable', () => {
    it('PluginDisabledEvent is update-shaped over the enablement snapshot', () => {
      const event = new PluginDisabledEvent(
        { id: 'plg_1', slug: 'demo-sink', enabled: true },
        { id: 'plg_1', slug: 'demo-sink', enabled: false },
        initiatedAt,
      );

      expect(event.action).toBe('update');
      expect(event.before.enabled).toBe(true);
      expect(event.after.enabled).toBe(false);
    });
  });

  describe('config updates share one routing key across two subjects', () => {
    it('server-scope and household-scope config events use PluginEvent.ConfigUpdated with distinct subjects', () => {
      const serverEvent = new PluginConfigUpdatedEvent(
        { id: 'plg_1', slug: 'demo-sink', config: { webhookUrl: 'https://old.example.com' } },
        { id: 'plg_1', slug: 'demo-sink', config: { webhookUrl: 'https://new.example.com' } },
        initiatedAt,
      );
      const householdEvent = new HouseholdPluginConfigUpdatedEvent(
        { id: 'hp_1', householdId: 'hh_1', pluginId: 'plg_1', config: {} },
        { id: 'hp_1', householdId: 'hh_1', pluginId: 'plg_1', config: { digestDay: 'monday' } },
        initiatedAt,
      );

      expect(PluginConfigUpdatedEvent.eventName).toBe(PluginEvent.ConfigUpdated);
      expect(HouseholdPluginConfigUpdatedEvent.eventName).toBe(PluginEvent.ConfigUpdated);
      expect(serverEvent.subject).toBe('Plugin');
      expect(householdEvent.subject).toBe('HouseholdPlugin');
      expect(householdEvent.subjectId).toBe('hp_1');
    });
  });

  describe('PluginUpdateCheckCompletedEvent', () => {
    it('carries updateAvailable as context over the persisted check columns', () => {
      const event = new PluginUpdateCheckCompletedEvent(
        {
          id: 'plg_1',
          slug: 'demo-sink',
          lastUpdateCheckAt: null,
          latestKnownVersion: null,
          latestKnownChannel: null,
          securityAdvisory: null,
        },
        {
          id: 'plg_1',
          slug: 'demo-sink',
          lastUpdateCheckAt: new Date('2026-07-22T11:00:00.000Z'),
          latestKnownVersion: '1.3.0',
          latestKnownChannel: 'stable',
          securityAdvisory: null,
        },
        true,
        initiatedAt,
      );

      expect(event.updateAvailable).toBe(true);
      expect(event.action).toBe('update');
      expect(event.after.latestKnownVersion).toBe('1.3.0');
    });
  });

  describe('grant decisions (#59 durable-denial model)', () => {
    const grantRow = {
      id: 'grant_1',
      pluginId: 'plg_1',
      scopeType: PluginGrantScope.Household,
      scopeId: 'hh_1',
      permissionSlug: 'plugin|demo-sink|update:calendar',
      status: PluginGrantStatus.Granted,
      decidedRiskLevel: RiskLevel.Low,
    };
    const context = { manifestVersion: '1.2.0', actId: 'act_1' };

    it('first decision is create-shaped', () => {
      const event = new PluginGrantCreatedEvent(null, grantRow, context, initiatedAt);

      expect(event.action).toBe('create');
      expect(event.subject).toBe('PluginGrant');
      expect(PluginGrantCreatedEvent.eventName).toBe(PluginEvent.GrantCreated);
    });

    it('a Denied → Granted flip is update-shaped on the same row', () => {
      const event = new PluginGrantCreatedEvent(
        { ...grantRow, status: PluginGrantStatus.Denied },
        grantRow,
        context,
        initiatedAt,
      );

      expect(event.action).toBe('update');
      expect(event.before?.status).toBe(PluginGrantStatus.Denied);
    });

    it('rejection events carry the Denied row as the after snapshot', () => {
      const denied = { ...grantRow, status: PluginGrantStatus.Denied };
      const event = new PluginGrantRejectedEvent(null, denied, context, initiatedAt);

      expect(event.after.status).toBe(PluginGrantStatus.Denied);
      expect(PluginGrantRejectedEvent.eventName).toBe(PluginEvent.GrantRejected);
    });

    it('revocation is delete-shaped and carries the rejected staged update that caused it (#211, #1152)', () => {
      const event = new PluginGrantRevokedEvent(grantRow, 'staged-update-rejected', context, initiatedAt);

      expect(event.action).toBe('delete');
      expect(event.after).toBeNull();
      expect(event.reason).toBe('staged-update-rejected');
      expect(event.before.decidedRiskLevel).toBe(RiskLevel.Low);
      expect(PluginGrantRevokedEvent.eventName).toBe(PluginEvent.GrantRevoked);
    });
  });

  describe('HouseholdPluginReconsentRequestedEvent', () => {
    it('announces the outstanding slugs and manifest version with an unchanged row (#1149)', () => {
      const unit = { id: 'hp_1', householdId: 'hh_1', pluginId: 'plg_1', enabled: true };
      const event = new HouseholdPluginReconsentRequestedEvent(
        unit,
        ['plugin|demo-sink|update:calendar', 'calendar:read'],
        '1.3.0',
        initiatedAt,
      );

      expect(event.outstandingPermissionSlugs).toEqual(['plugin|demo-sink|update:calendar', 'calendar:read']);
      expect(event.manifestVersion).toBe('1.3.0');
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
      const event = new UserPluginReconsentRequestedEvent(unit, ['read:user_digest'], '1.3.0', initiatedAt);

      expect(event.outstandingPermissionSlugs).toEqual(['read:user_digest']);
      expect(event.manifestVersion).toBe('1.3.0');
      expect(event.subject).toBe('UserPlugin');
      expect(event.subjectId).toBe('up_1');
      expect(event.before).toBe(event.after);
      expect(UserPluginReconsentRequestedEvent.eventName).toBe(PluginEvent.ReconsentRequested);
    });
  });

  describe('HouseholdPluginUpdatedEvent', () => {
    it('announces the activated manifest version with an unchanged row (#1153)', () => {
      const unit = { id: 'hp_1', householdId: 'hh_1', pluginId: 'plg_1', enabled: true };
      const event = new HouseholdPluginUpdatedEvent(unit, '1.3.0', initiatedAt);

      expect(event.manifestVersion).toBe('1.3.0');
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
      const event = new UserPluginUpdatedEvent(unit, '1.3.0', initiatedAt);

      expect(event.manifestVersion).toBe('1.3.0');
      expect(event.subject).toBe('UserPlugin');
      expect(event.subjectId).toBe('up_1');
      expect(event.before).toBe(event.after);
      expect(UserPluginUpdatedEvent.eventName).toBe(PluginEvent.Updated);
    });
  });

  describe('base invariants', () => {
    it('rejects construction with both snapshots null (inherited MutationEvent guard)', () => {
      type Snapshot = Readonly<{ enabled: boolean; id: string; slug: string }>;

      expect(
        () => new PluginDisabledEvent(null as unknown as Snapshot, null as unknown as Snapshot, initiatedAt),
      ).toThrow(TypeError);
    });
  });
});
