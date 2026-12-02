import type { Actor, AuditContextService } from '@bge/actor-context';
import { MutationEvent } from '@bge/actor-context';
import type { DatabaseService, Plugin, PluginLifecycleEvent } from '@bge/database';
import {
  PluginConsentActKind,
  PluginGrantScope,
  PluginGrantStatus,
  PluginLifecycleEventType,
  ResourceType,
  RiskLevel,
} from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { PluginEvent, buildPluginArtifactSha256 as sha } from '@boardgamesempire/plugin-contract';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { PluginConfigEventsService } from '../config/plugin-config-events.service';
import type { ConsentActOutcome } from '../events/consent-unit.events';
import {
  PluginConsentGivenEvent,
  PluginConsentRefusedEvent,
  PluginUnitSwitchedOffEvent,
  PluginUnitSwitchedOnEvent,
} from '../events/consent-unit.events';
import type { PluginProvenance } from '../events/plugin.events';
import {
  HouseholdPluginConfigUpdatedEvent,
  HouseholdPluginEnabledEvent,
  HouseholdPluginReconsentRequestedEvent,
  HouseholdPluginUpdatedEvent,
  PluginConfigUpdatedEvent,
  PluginDisabledEvent,
  PluginGrantCreatedEvent,
  PluginGrantRevokedEvent,
  PluginInstalledEvent,
  PluginLoadFailedEvent,
  PluginUninstalledEvent,
  PluginUpdateApprovedEvent,
  PluginUpdateCheckCompletedEvent,
  PluginUpdatePendingEvent,
  PluginUpdateRejectedEvent,
  UserPluginDisabledEvent,
  UserPluginReconsentRequestedEvent,
  UserPluginUpdatedEvent,
} from '../events/plugin.events';
import { PluginLifecycleListener, UNATTRIBUTED_LIFECYCLE_ACTOR } from './plugin-lifecycle.listener';

class UnrelatedMutationEvent extends MutationEvent<{ id: string }> {
  readonly subject = ResourceType.Plugin;
  readonly subjectId: string;

  constructor(after: { id: string }) {
    super(null, after, new Date());
    this.subjectId = after.id;
  }
}

describe('PluginLifecycleListener', () => {
  const initiatedAt = new Date('2026-07-24T00:00:00.000Z');
  const actor: Actor = { kind: 'user', userId: 'user-1' };

  /** A staged plugin artifact's provenance, for the staged-update and update-approval rows (#1096). */
  const stagedProvenance: PluginProvenance = {
    sha256: sha('c'),
    url: 'https://registry.example/demo-sink-1.3.0.tgz',
    registrySlug: 'bge-official',
  };

  let emitter: EventEmitter2;
  let db: MockDatabaseService;
  let auditContext: jest.Mocked<Pick<AuditContextService, 'getActor' | 'getCorrelationId'>>;
  let configEvents: jest.Mocked<Pick<PluginConfigEventsService, 'publish'>>;
  let listener: PluginLifecycleListener;

  const flush = async (): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve));
  };

  const createdRow = (): Record<string, unknown> => {
    const call = db.pluginLifecycleEvent.create.mock.calls.at(-1);
    if (!call) {
      throw new Error('pluginLifecycleEvent.create was not called');
    }

    return (call[0] as { data: Record<string, unknown> }).data;
  };

  beforeEach(() => {
    emitter = new EventEmitter2();
    db = createMockDatabaseService();
    db.pluginLifecycleEvent.create.mockResolvedValue({} as PluginLifecycleEvent);
    auditContext = {
      getActor: jest.fn().mockReturnValue(actor),
      getCorrelationId: jest.fn().mockReturnValue('corr-1'),
    } as unknown as jest.Mocked<Pick<AuditContextService, 'getActor' | 'getCorrelationId'>>;
    configEvents = { publish: jest.fn().mockResolvedValue(undefined) } as unknown as jest.Mocked<
      Pick<PluginConfigEventsService, 'publish'>
    >;

    listener = new PluginLifecycleListener(
      emitter,
      db as unknown as DatabaseService,
      auditContext as unknown as AuditContextService,
      configEvents as unknown as PluginConfigEventsService,
    );
    listener.onModuleInit();
  });

  afterEach(() => {
    listener.onApplicationShutdown();
  });

  describe('registration and filtering', () => {
    it('ignores lifecycle routing keys carrying a non-MutationEvent payload', async () => {
      emitter.emit(PluginEvent.Enabled, { id: 'plugin-1', slug: 'demo-sink' });
      await flush();

      expect(db.pluginLifecycleEvent.create).not.toHaveBeenCalled();
    });

    it('ignores MutationEvents on non-lifecycle routing keys (plugin-emitted domain events)', async () => {
      emitter.emit('plugin.demo-sink.digest-sent', new UnrelatedMutationEvent({ id: 'x' }));
      await flush();

      expect(db.pluginLifecycleEvent.create).not.toHaveBeenCalled();
    });

    it('stops handling after onApplicationShutdown', async () => {
      listener.onApplicationShutdown();

      emitter.emit(
        PluginEvent.Disabled,
        new PluginDisabledEvent(
          { id: 'plugin-1', slug: 'demo-sink', enabled: true },
          { id: 'plugin-1', slug: 'demo-sink', enabled: false },
          initiatedAt,
        ),
      );
      await flush();

      expect(db.pluginLifecycleEvent.create).not.toHaveBeenCalled();
      listener.onModuleInit();
    });
  });

  describe('row shapes', () => {
    it('persists an Installed row with provenance, grants, and audit findings in the payload', async () => {
      const provenance: PluginProvenance = {
        sha256: sha('b'),
        url: 'https://registry.example/p.tgz',
        registrySlug: 'bge-official',
      };
      const event = new PluginInstalledEvent(
        {
          id: 'plugin-1',
          slug: 'demo-sink',
          version: '1.2.3',
          category: 'FeedbackSink',
          scope: 'Server',
          enabled: false,
        },
        {
          provenance,
          grantedPermissions: [
            { slug: 'plugin.demo-sink.send', required: true, consentScope: 'server', reason: 'Send digests' },
          ],
          auditFindings: null,
          staticAnalysis: [],
          acknowledgedForbiddenImports: [],
          actId: 'act-install',
        },
        initiatedAt,
      );

      emitter.emit(PluginEvent.Installed, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          pluginId: 'plugin-1',
          pluginSlug: 'demo-sink',
          event: PluginLifecycleEventType.Installed,
          actorKind: 'user',
          actorUserId: 'user-1',
          correlationId: 'corr-1',
          manifestVersion: '1.2.3',
          scopeType: null,
          scopeId: null,
          occurredAt: event.occurredAt,
          payload: expect.objectContaining({
            provenance,
            auditFindings: null,
            staticAnalysis: [],
            acknowledgedForbiddenImports: [],
            // The InstallAccept act that holds what the server admin was shown (#1336).
            actId: 'act-install',
          }),
        }),
      );

      // The stored payload carries the same three names the inventory serves
      // to the client, with no column-style alias beside them (#1117).
      const payload = createdRow()['payload'] as { provenance: Record<string, unknown> };
      expect(Object.keys(payload.provenance).sort()).toEqual(['registrySlug', 'sha256', 'url']);
    });

    /** D-CN on #59/#370: the reset flag rides the same payload the seeded grants already do. */
    it('persists an UpdateApproved row carrying granted permissions, the decisions it changed, the retained-config reset flag and the act (#1336, #1153)', async () => {
      const event = new PluginUpdateApprovedEvent(
        { id: 'plugin-1', slug: 'demo-sink', version: '1.2.0', pendingVersion: '1.3.0', pendingStagingId: 'staging-1' },
        { id: 'plugin-1', slug: 'demo-sink', version: '1.3.0', pendingVersion: null, pendingStagingId: null },
        stagedProvenance,
        [{ slug: 'plugin.demo-sink.send', required: true, consentScope: 'server', reason: 'Send digests' }],
        [
          {
            permissionSlug: 'plugin.demo-sink.send',
            before: { status: PluginGrantStatus.Denied, decidedRiskLevel: RiskLevel.Low },
            after: { status: PluginGrantStatus.Granted, decidedRiskLevel: RiskLevel.Low },
          },
        ],
        true,
        'act-approve',
        initiatedAt,
      );

      emitter.emit(PluginEvent.UpdateApproved, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          pluginId: 'plugin-1',
          pluginSlug: 'demo-sink',
          event: PluginLifecycleEventType.UpdateApproved,
          payload: expect.objectContaining({
            grantedPermissions: [
              { slug: 'plugin.demo-sink.send', required: true, consentScope: 'server', reason: 'Send digests' },
            ],
            // A denial the approval overturned is recorded on the approval's
            // own row, as it stood and as the approval left it (#1153).
            changedDecisions: [
              {
                permissionSlug: 'plugin.demo-sink.send',
                before: { status: PluginGrantStatus.Denied, decidedRiskLevel: RiskLevel.Low },
                after: { status: PluginGrantStatus.Granted, decidedRiskLevel: RiskLevel.Low },
              },
            ],
            retainedConfigReset: true,
            actId: 'act-approve',
          }),
        }),
      );
    });

    it('records which staging an approval answered, from the row before it was cleared (#357)', async () => {
      emitter.emit(
        PluginEvent.UpdateApproved,
        new PluginUpdateApprovedEvent(
          {
            id: 'plugin-1',
            slug: 'demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-2',
          },
          { id: 'plugin-1', slug: 'demo-sink', version: '1.3.0', pendingVersion: null, pendingStagingId: null },
          stagedProvenance,
          [],
          [],
          false,
          null,
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({ payload: expect.objectContaining({ stagingId: 'staging-2', changedDecisions: [] }) }),
      );
    });

    it("records the activated artifact's provenance on the update-approval row (#1096)", async () => {
      emitter.emit(
        PluginEvent.UpdateApproved,
        new PluginUpdateApprovedEvent(
          {
            id: 'plugin-1',
            slug: 'demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-1',
          },
          { id: 'plugin-1', slug: 'demo-sink', version: '1.3.0', pendingVersion: null, pendingStagingId: null },
          stagedProvenance,
          [],
          [],
          false,
          'act-approve',
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.UpdateApproved,
          payload: expect.objectContaining({ provenance: stagedProvenance }),
        }),
      );
    });

    it("records the staged artifact's provenance on the staged-update row (#1096)", async () => {
      emitter.emit(
        PluginEvent.UpdatePending,
        new PluginUpdatePendingEvent(
          { id: 'plugin-1', slug: 'demo-sink', version: '1.2.0', pendingVersion: null, pendingStagingId: null },
          {
            id: 'plugin-1',
            slug: 'demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-1',
          },
          stagedProvenance,
          [],
          [],
          initiatedAt,
        ),
      );
      await flush();

      const payload = createdRow()['payload'] as Record<string, unknown>;
      expect(payload['provenance']).toEqual(stagedProvenance);
      // One name for the plugin artifact's origin, the one install's row uses.
      expect(payload).not.toHaveProperty('pendingSha256');
    });

    it('records the staging id on update_pending, so two stagings of one artifact stay apart (#357)', async () => {
      emitter.emit(
        PluginEvent.UpdatePending,
        new PluginUpdatePendingEvent(
          { id: 'plugin-1', slug: 'demo-sink', version: '1.2.0', pendingVersion: null, pendingStagingId: null },
          {
            id: 'plugin-1',
            slug: 'demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-1',
          },
          stagedProvenance,
          [],
          [],
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.UpdatePending,
          payload: expect.objectContaining({ pendingVersion: '1.3.0', stagingId: 'staging-1' }),
        }),
      );
    });

    it('records which staging a rejection answered, which the cleared row no longer names, and that it deleted no pre-consent (#357, #1153)', async () => {
      emitter.emit(
        PluginEvent.UpdateRejected,
        new PluginUpdateRejectedEvent(
          {
            id: 'plugin-1',
            slug: 'demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-1',
          },
          { id: 'plugin-1', slug: 'demo-sink', version: '1.2.0', pendingVersion: null, pendingStagingId: null },
          [],
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          pluginId: 'plugin-1',
          pluginSlug: 'demo-sink',
          event: PluginLifecycleEventType.UpdateRejected,
          scopeType: null,
          scopeId: null,
          payload: { stagingId: 'staging-1', deletedPreConsents: [] },
        }),
      );
    });

    it('lists the pre-consents a rejection deleted on its row, by consent unit and with the act that gave each (#1153)', async () => {
      const deletedPreConsents = [
        {
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-1',
          permissionSlug: 'events:read',
          status: PluginGrantStatus.Granted,
          decidedRiskLevel: RiskLevel.Medium,
          actId: 'act-hh',
        },
        {
          scopeType: PluginGrantScope.User,
          scopeId: 'user-1',
          permissionSlug: 'notes:read',
          status: PluginGrantStatus.Denied,
          decidedRiskLevel: RiskLevel.Low,
          actId: 'act-user',
        },
      ];

      emitter.emit(
        PluginEvent.UpdateRejected,
        new PluginUpdateRejectedEvent(
          {
            id: 'plugin-1',
            slug: 'demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-1',
          },
          { id: 'plugin-1', slug: 'demo-sink', version: '1.2.0', pendingVersion: null, pendingStagingId: null },
          deletedPreConsents,
          initiatedAt,
        ),
      );
      await flush();

      // The plugin's row, not a unit's: nobody in a unit did anything.
      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.UpdateRejected,
          scopeType: null,
          scopeId: null,
          payload: { stagingId: 'staging-1', deletedPreConsents },
        }),
      );
    });

    it('persists a LoadFailed row carrying the error detail', async () => {
      const event = new PluginLoadFailedEvent(
        { id: 'plugin-1', slug: 'demo-sink', loadFailed: false, loadError: null },
        { id: 'plugin-1', slug: 'demo-sink', loadFailed: true, loadError: 'entrypoint missing' },
        initiatedAt,
      );

      emitter.emit(PluginEvent.LoadFailed, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.LoadFailed,
          pluginSlug: 'demo-sink',
          payload: { loadError: 'entrypoint missing' },
        }),
      );
    });

    it('persists grant rows with scope coordinates, translating the Server empty-string sentinel to null', async () => {
      const event = new PluginGrantCreatedEvent(
        null,
        {
          id: 'grant-1',
          pluginId: 'plugin-1',
          scopeType: PluginGrantScope.Server,
          scopeId: '',
          permissionSlug: 'plugin.demo-sink.send',
          status: PluginGrantStatus.Granted,
          decidedRiskLevel: RiskLevel.Low,
        },
        { manifestVersion: '1.2.3', actId: 'act-1' },
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

      emitter.emit(PluginEvent.GrantCreated, event);
      await flush();

      expect(db.plugin.findUnique).toHaveBeenCalledWith({ where: { id: 'plugin-1' }, select: { slug: true } });
      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.GrantCreated,
          pluginSlug: 'demo-sink',
          scopeType: PluginGrantScope.Server,
          scopeId: null,
          manifestVersion: '1.2.3',
          payload: {
            permissionSlug: 'plugin.demo-sink.send',
            status: PluginGrantStatus.Granted,
            decidedRiskLevel: RiskLevel.Low,
            actId: 'act-1',
          },
        }),
      );
    });

    // The decision row no longer stores the manifest version, so the event's
    // context is the only source of it and of the consent act behind it (#1150).
    it("records a grant event's manifest version and act id from the event's context (#1150)", async () => {
      const event = new PluginGrantCreatedEvent(
        null,
        {
          id: 'grant-1',
          pluginId: 'plugin-1',
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-1',
          permissionSlug: 'plugin.demo-sink.send',
          status: PluginGrantStatus.Granted,
          decidedRiskLevel: RiskLevel.Low,
        },
        { manifestVersion: '2.0.0', actId: 'act-1' },
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

      emitter.emit(PluginEvent.GrantCreated, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          manifestVersion: '2.0.0',
          payload: expect.objectContaining({ actId: 'act-1' }),
        }),
      );
    });

    // A server admin's decision is written by a consent act too, so its row
    // names the act as a household's or user's does (#1336).
    it("records a server-scope grant event's manifest version and act id from the event's context (#1336)", async () => {
      const event = new PluginGrantCreatedEvent(
        null,
        {
          id: 'grant-1',
          pluginId: 'plugin-1',
          scopeType: PluginGrantScope.Server,
          scopeId: '',
          permissionSlug: 'plugin.demo-sink.send',
          status: PluginGrantStatus.Granted,
          decidedRiskLevel: RiskLevel.Low,
        },
        { manifestVersion: '2.0.0', actId: 'act-server' },
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

      emitter.emit(PluginEvent.GrantCreated, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          manifestVersion: '2.0.0',
          payload: expect.objectContaining({ actId: 'act-server' }),
        }),
      );
    });

    it('records the labeled placeholder slug when the plugin row is gone (uninstall race)', async () => {
      const event = new PluginGrantCreatedEvent(
        null,
        {
          id: 'grant-1',
          pluginId: 'plugin-gone',
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-1',
          permissionSlug: 'plugin.x.y',
          status: PluginGrantStatus.Granted,
          decidedRiskLevel: RiskLevel.Low,
        },
        { manifestVersion: '1.0.0', actId: 'act-1' },
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue(null);

      emitter.emit(PluginEvent.GrantCreated, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          pluginSlug: 'unknown',
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-1',
        }),
      );
    });

    it('persists a GrantRevoked row from the BEFORE snapshot with the reason and the act that wrote it — the deleted grant leaves only this record (#211, #1150)', async () => {
      const event = new PluginGrantRevokedEvent(
        {
          id: 'grant-1',
          pluginId: 'plugin-1',
          scopeType: PluginGrantScope.User,
          scopeId: 'user-1',
          permissionSlug: 'read:public_content',
          status: PluginGrantStatus.Granted,
          decidedRiskLevel: RiskLevel.Medium,
        },
        'staged-update-rejected',
        { manifestVersion: '1.2.3', actId: 'act-1' },
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

      emitter.emit(PluginEvent.GrantRevoked, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.GrantRevoked,
          scopeType: PluginGrantScope.User,
          scopeId: 'user-1',
          manifestVersion: '1.2.3',
          payload: {
            permissionSlug: 'read:public_content',
            decidedRiskLevel: RiskLevel.Medium,
            reason: 'staged-update-rejected',
            actId: 'act-1',
          },
        }),
      );
    });

    it('persists a household unit-switch flip with Household scope and the PLUGIN id — never the unit row id (#323)', async () => {
      // These classes share plugin.enabled/plugin.disabled with the
      // server-scope events; without their own identity branches the
      // subject-guarded fallback would refuse them.
      const event = new HouseholdPluginEnabledEvent(
        null,
        { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', enabled: true },
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

      emitter.emit(PluginEvent.Enabled, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.Enabled,
          pluginId: 'plugin-1',
          pluginSlug: 'demo-sink',
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-1',
          manifestVersion: null,
          payload: { actId: null },
        }),
      );
    });

    it('refuses — loudly, without a row — a non-Plugin-subject event no identity branch claims', async () => {
      // The fallback reads snapshot.id as the PLUGIN id; for a unit-subject
      // event that is the unit row's id, which would be silent provenance
      // corruption. A missing row plus an error log is the honest failure.
      class UnmappedUnitEvent extends MutationEvent<{ id: string }> {
        readonly subject = ResourceType.HouseholdPlugin;
        readonly subjectId: string;

        constructor(after: { id: string }) {
          super(null, after, initiatedAt);
          this.subjectId = after.id;
        }
      }

      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      emitter.emit(PluginEvent.Enabled, new UnmappedUnitEvent({ id: 'hp-9' }));
      await flush();

      expect(db.pluginLifecycleEvent.create).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No lifecycle identity mapping'));
      errorSpy.mockRestore();
    });

    it('persists a USER unit-switch flip with User scope coordinates (#323)', async () => {
      const event = new UserPluginDisabledEvent(
        { id: 'up-1', userId: 'user-9', pluginId: 'plugin-1', enabled: true },
        { id: 'up-1', userId: 'user-9', pluginId: 'plugin-1', enabled: false },
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

      emitter.emit(PluginEvent.Disabled, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.Disabled,
          pluginId: 'plugin-1',
          scopeType: PluginGrantScope.User,
          scopeId: 'user-9',
        }),
      );
    });

    it.each([
      {
        label: 'a household switch',
        routingKey: PluginEvent.Enabled,
        event: () =>
          new HouseholdPluginEnabledEvent(
            { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', enabled: false },
            { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', enabled: true },
            initiatedAt,
            { manifestVersion: '1.2.0', actId: 'act-1' },
          ),
      },
      {
        label: 'a user switch',
        routingKey: PluginEvent.Disabled,
        event: () =>
          new UserPluginDisabledEvent(
            { id: 'up-1', userId: 'user-9', pluginId: 'plugin-1', enabled: true },
            { id: 'up-1', userId: 'user-9', pluginId: 'plugin-1', enabled: false },
            initiatedAt,
            { manifestVersion: '1.2.0', actId: 'act-1' },
          ),
      },
      {
        label: 'a household config write',
        routingKey: PluginEvent.ConfigUpdated,
        event: () =>
          new HouseholdPluginConfigUpdatedEvent(
            { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', config: {} },
            { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', config: { webhookUrl: 'https://x' } },
            initiatedAt,
            { manifestVersion: '1.2.0', actId: 'act-1' },
          ),
      },
    ])(
      'persists $label a consent act made with the act id and its manifest version (#1150)',
      async ({ routingKey, event }) => {
        db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

        emitter.emit(routingKey, event());
        await flush();

        expect(createdRow()).toEqual(
          expect.objectContaining({ pluginId: 'plugin-1', manifestVersion: '1.2.0', payload: { actId: 'act-1' } }),
        );
      },
    );

    it('persists a ReconsentRequested row with the outstanding slugs and manifest version (#1149)', async () => {
      const event = new HouseholdPluginReconsentRequestedEvent(
        { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', enabled: true },
        ['plugin|demo-sink|update:calendar'],
        '1.3.0',
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

      emitter.emit(PluginEvent.ReconsentRequested, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.ReconsentRequested,
          pluginId: 'plugin-1',
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-1',
          manifestVersion: '1.3.0',
          payload: { outstandingPermissionSlugs: ['plugin|demo-sink|update:calendar'] },
        }),
      );
    });

    it('persists a USER ReconsentRequested row with User scope coordinates — the class, not the routing key, is the scope (#1149)', async () => {
      const event = new UserPluginReconsentRequestedEvent(
        { id: 'up-1', userId: 'user-1', pluginId: 'plugin-1', enabled: true },
        ['read:user_digest'],
        '1.3.0',
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

      emitter.emit(PluginEvent.ReconsentRequested, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.ReconsentRequested,
          scopeType: PluginGrantScope.User,
          scopeId: 'user-1',
          manifestVersion: '1.3.0',
          payload: { outstandingPermissionSlugs: ['read:user_digest'] },
        }),
      );
    });

    describe('consent-unit events (#1153)', () => {
      const act: ConsentActOutcome = {
        actId: 'act-1',
        actKind: PluginConsentActKind.Review,
        manifestVersion: '1.2.0',
        granted: [{ permissionSlug: 'calendar:read', decidedRiskLevel: RiskLevel.Low }],
        refused: [{ permissionSlug: 'contacts:read', decidedRiskLevel: RiskLevel.Medium }],
        requiredSetRefused: false,
        switchedOff: false,
        configWritten: true,
      };

      /** The act's outcome as its lifecycle row stores it: every key but the manifest version, which has its column. */
      const actPayload = {
        actId: 'act-1',
        actKind: PluginConsentActKind.Review,
        granted: [{ permissionSlug: 'calendar:read', decidedRiskLevel: RiskLevel.Low }],
        refused: [{ permissionSlug: 'contacts:read', decidedRiskLevel: RiskLevel.Medium }],
        requiredSetRefused: false,
        switchedOff: false,
        configWritten: true,
      };

      const householdUnit = { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', enabled: true };
      const userUnit = { id: 'up-1', userId: 'user-9', pluginId: 'plugin-1', enabled: true };

      it("persists a household act's ConsentGiven row with Household scope, the act's version and its outcome", async () => {
        db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

        emitter.emit(
          PluginEvent.ConsentGiven,
          new PluginConsentGivenEvent(
            { scopeType: 'Household', before: householdUnit, after: householdUnit },
            act,
            initiatedAt,
          ),
        );
        await flush();

        expect(createdRow()).toEqual(
          expect.objectContaining({
            event: PluginLifecycleEventType.ConsentGiven,
            pluginId: 'plugin-1',
            pluginSlug: 'demo-sink',
            scopeType: PluginGrantScope.Household,
            scopeId: 'household-1',
            manifestVersion: '1.2.0',
            payload: actPayload,
          }),
        );
      });

      it("persists a user act's ConsentRefused row with User scope and the act's outcome", async () => {
        db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

        emitter.emit(
          PluginEvent.ConsentRefused,
          new PluginConsentRefusedEvent({ scopeType: 'User', before: userUnit, after: userUnit }, act, initiatedAt),
        );
        await flush();

        expect(createdRow()).toEqual(
          expect.objectContaining({
            event: PluginLifecycleEventType.ConsentRefused,
            pluginId: 'plugin-1',
            scopeType: PluginGrantScope.User,
            scopeId: 'user-9',
            manifestVersion: '1.2.0',
            payload: actPayload,
          }),
        );
      });

      it("persists a server act's UnitSwitchedOn row with Server scope and the slug from the unit, not a lookup", async () => {
        emitter.emit(
          PluginEvent.UnitSwitchedOn,
          new PluginUnitSwitchedOnEvent(
            {
              scopeType: 'Server',
              before: { id: 'plugin-1', slug: 'demo-sink', enabled: false },
              after: { id: 'plugin-1', slug: 'demo-sink', enabled: true },
            },
            act,
            initiatedAt,
          ),
        );
        await flush();

        expect(db.plugin.findUnique).not.toHaveBeenCalled();
        expect(createdRow()).toEqual(
          expect.objectContaining({
            event: PluginLifecycleEventType.UnitSwitchedOn,
            pluginId: 'plugin-1',
            pluginSlug: 'demo-sink',
            scopeType: PluginGrantScope.Server,
            scopeId: null,
            manifestVersion: '1.2.0',
            payload: actPayload,
          }),
        );
      });

      it('persists a household switch-on no act caused with no manifest version and a null act id', async () => {
        db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

        emitter.emit(
          PluginEvent.UnitSwitchedOn,
          new PluginUnitSwitchedOnEvent(
            { scopeType: 'Household', before: { ...householdUnit, enabled: false }, after: householdUnit },
            null,
            initiatedAt,
          ),
        );
        await flush();

        expect(createdRow()).toEqual(
          expect.objectContaining({
            event: PluginLifecycleEventType.UnitSwitchedOn,
            scopeType: PluginGrantScope.Household,
            scopeId: 'household-1',
            manifestVersion: null,
            payload: { actId: null },
          }),
        );
      });

      it('persists a server UnitSwitchedOff row with Server scope, a null scope id and a null act id', async () => {
        emitter.emit(
          PluginEvent.UnitSwitchedOff,
          new PluginUnitSwitchedOffEvent(
            {
              scopeType: 'Server',
              before: { id: 'plugin-1', slug: 'demo-sink', enabled: true },
              after: { id: 'plugin-1', slug: 'demo-sink', enabled: false },
            },
            initiatedAt,
          ),
        );
        await flush();

        expect(createdRow()).toEqual(
          expect.objectContaining({
            event: PluginLifecycleEventType.UnitSwitchedOff,
            pluginId: 'plugin-1',
            pluginSlug: 'demo-sink',
            scopeType: PluginGrantScope.Server,
            scopeId: null,
            manifestVersion: null,
            payload: { actId: null },
          }),
        );
      });

      it('persists an Updated row for a household unit with the activated version and an empty payload', async () => {
        db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

        emitter.emit(PluginEvent.Updated, new HouseholdPluginUpdatedEvent(householdUnit, '1.3.0', initiatedAt));
        await flush();

        expect(createdRow()).toEqual(
          expect.objectContaining({
            event: PluginLifecycleEventType.Updated,
            pluginId: 'plugin-1',
            pluginSlug: 'demo-sink',
            scopeType: PluginGrantScope.Household,
            scopeId: 'household-1',
            manifestVersion: '1.3.0',
            payload: {},
          }),
        );
      });

      it('persists an Updated row for a user unit with User scope coordinates', async () => {
        db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

        emitter.emit(PluginEvent.Updated, new UserPluginUpdatedEvent(userUnit, '1.3.0', initiatedAt));
        await flush();

        expect(createdRow()).toEqual(
          expect.objectContaining({
            event: PluginLifecycleEventType.Updated,
            scopeType: PluginGrantScope.User,
            scopeId: 'user-9',
            manifestVersion: '1.3.0',
            payload: {},
          }),
        );
      });
    });

    it('persists an UpdateCheckCompleted row with the updateAvailable flag', async () => {
      const snapshot = {
        id: 'plugin-1',
        slug: 'demo-sink',
        lastUpdateCheckAt: new Date(),
        latestKnownVersion: '2.0.0',
        latestKnownChannel: 'stable',
        securityAdvisory: null,
      };
      const event = new PluginUpdateCheckCompletedEvent(snapshot, snapshot, true, initiatedAt);

      emitter.emit(PluginEvent.UpdateCheckCompleted, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.UpdateCheckCompleted,
          payload: { updateAvailable: true },
        }),
      );
    });

    it('falls back to the unattributed system actor when no CLS scope is populated', async () => {
      auditContext.getActor.mockReturnValue(null);
      auditContext.getCorrelationId.mockReturnValue(null);

      emitter.emit(
        PluginEvent.Disabled,
        new PluginDisabledEvent(
          { id: 'plugin-1', slug: 'demo-sink', enabled: true },
          { id: 'plugin-1', slug: 'demo-sink', enabled: false },
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          actor: { kind: 'system', reason: UNATTRIBUTED_LIFECYCLE_ACTOR.reason },
          actorKind: 'system',
          actorUserId: null,
          correlationId: null,
        }),
      );
    });
  });

  describe('uninstalled rows', () => {
    it('persists the affected-unit coordinates and the uninstalled version — the durable record for #324', async () => {
      emitter.emit(
        PluginEvent.Uninstalled,
        new PluginUninstalledEvent(
          { id: 'plugin-1', slug: 'demo-sink', version: '1.2.0' },
          [
            { scopeType: 'Household', householdId: 'hh_1' },
            { scopeType: 'User', userId: 'usr_1' },
          ],
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          pluginId: 'plugin-1',
          pluginSlug: 'demo-sink',
          event: PluginLifecycleEventType.Uninstalled,
          manifestVersion: '1.2.0',
          payload: {
            affectedUnits: [
              { scopeType: 'Household', householdId: 'hh_1' },
              { scopeType: 'User', userId: 'usr_1' },
            ],
          },
        }),
      );
    });
  });

  describe('config reload publication', () => {
    it('publishes a reload for SERVER-scope config updates', async () => {
      const event = new PluginConfigUpdatedEvent(
        { id: 'plugin-1', slug: 'demo-sink', config: { a: 1 } },
        { id: 'plugin-1', slug: 'demo-sink', config: { a: 2 } },
        initiatedAt,
      );

      emitter.emit(PluginEvent.ConfigUpdated, event);
      await flush();

      expect(configEvents.publish).toHaveBeenCalledWith({ slug: 'demo-sink' });
    });

    it('publishes the reload even when the provenance write fails — functional state over the record', async () => {
      db.pluginLifecycleEvent.create.mockRejectedValue(new Error('db down'));
      const event = new PluginConfigUpdatedEvent(
        { id: 'plugin-1', slug: 'demo-sink', config: { a: 1 } },
        { id: 'plugin-1', slug: 'demo-sink', config: { a: 2 } },
        initiatedAt,
      );

      emitter.emit(PluginEvent.ConfigUpdated, event);
      await flush();

      expect(configEvents.publish).toHaveBeenCalledWith({ slug: 'demo-sink' });
    });

    it('publishes a reload on uninstall so every process drops the tombstoned plugin’s snapshot', async () => {
      emitter.emit(
        PluginEvent.Uninstalled,
        new PluginUninstalledEvent({ id: 'plugin-1', slug: 'demo-sink', version: '1.2.0' }, [], initiatedAt),
      );
      await flush();

      // The refresh finds a tombstone and evicts; without the message the
      // stale snapshot would live until the next backstop interval.
      expect(configEvents.publish).toHaveBeenCalledWith({ slug: 'demo-sink' });
    });

    it('does NOT publish for household-scope config updates sharing the routing key', async () => {
      const event = new HouseholdPluginConfigUpdatedEvent(
        { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', config: { a: 1 } },
        { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', config: { a: 2 } },
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue({ slug: 'demo-sink' } as Plugin);

      emitter.emit(PluginEvent.ConfigUpdated, event);
      await flush();

      expect(db.pluginLifecycleEvent.create).toHaveBeenCalledTimes(1);
      expect(configEvents.publish).not.toHaveBeenCalled();
    });
  });

  describe('failure isolation', () => {
    it('never throws into the emitter when persistence fails', async () => {
      db.pluginLifecycleEvent.create.mockRejectedValue(new Error('db down'));

      expect(() =>
        emitter.emit(
          PluginEvent.Disabled,
          new PluginDisabledEvent(
            { id: 'plugin-1', slug: 'demo-sink', enabled: true },
            { id: 'plugin-1', slug: 'demo-sink', enabled: false },
            initiatedAt,
          ),
        ),
      ).not.toThrow();
      await flush();
    });
  });
});
