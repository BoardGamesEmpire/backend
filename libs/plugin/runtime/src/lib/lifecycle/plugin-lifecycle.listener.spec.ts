import type { Actor, AuditContextService } from '@bge/actor-context';
import { MutationEvent } from '@bge/actor-context';
import type { DatabaseService, Plugin, PluginLifecycleEvent } from '@bge/database';
import {
  PluginConsentActKind,
  PluginExecutionMode,
  PluginGrantScope,
  PluginGrantStatus,
  PluginLifecycleEventType,
  PluginReleaseChannel,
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
import type { AdvisoryCheckRecord, PluginProvenance } from '../events/plugin.events';
import {
  HouseholdPluginConfigUpdatedEvent,
  HouseholdPluginReconsentRequestedEvent,
  HouseholdPluginUpdatedEvent,
  PluginConfigUpdatedEvent,
  PluginExecutionModeChangedEvent,
  PluginInstalledEvent,
  PluginLoadFailedEvent,
  PluginUninstalledEvent,
  PluginUpdateApprovedEvent,
  PluginUpdateCheckCompletedEvent,
  PluginUpdatePendingEvent,
  PluginUpdateRejectedEvent,
  UserPluginConfigUpdatedEvent,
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

const advisoryCheck = (findings: AdvisoryCheckRecord['findings']): AdvisoryCheckRecord => ({
  acknowledgedPackages: [],
  checkedAt: '2026-12-21T10:00:00.000Z',
  failure: null,
  findings,
  outcome: findings === null ? 'NothingToCheck' : 'Checked',
  skipConfirmed: false,
  upstreamStatus: null,
});

describe('PluginLifecycleListener', () => {
  const initiatedAt = new Date('2026-07-24T00:00:00.000Z');
  const actor: Actor = { kind: 'user', userId: 'user-1' };

  /** A staged plugin artifact's provenance, for the staged-update and update-approval rows (#1096). */
  const stagedProvenance: PluginProvenance = {
    sha256: sha('c'),
    url: 'https://registry.example/acme.demo-sink-1.3.0.tgz',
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
      emitter.emit(PluginEvent.UnitSwitchedOff, { id: 'plugin-1', slug: 'acme.demo-sink' });
      await flush();

      expect(db.pluginLifecycleEvent.create).not.toHaveBeenCalled();
    });

    it('ignores MutationEvents on non-lifecycle routing keys (plugin-emitted domain events)', async () => {
      emitter.emit('plugin.acme.demo-sink.digest-sent', new UnrelatedMutationEvent({ id: 'x' }));
      await flush();

      expect(db.pluginLifecycleEvent.create).not.toHaveBeenCalled();
    });

    it('stops handling after onApplicationShutdown', async () => {
      listener.onApplicationShutdown();

      emitter.emit(
        PluginEvent.UnitSwitchedOff,
        new PluginUnitSwitchedOffEvent(
          {
            scopeType: 'Server',
            before: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: true },
            after: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: false },
          },
          initiatedAt,
        ),
      );
      await flush();

      expect(db.pluginLifecycleEvent.create).not.toHaveBeenCalled();
      listener.onModuleInit();
    });
  });

  describe('row shapes', () => {
    it('persists an Installed row with provenance, grants, and the advisory check in the payload', async () => {
      const provenance: PluginProvenance = {
        sha256: sha('b'),
        url: 'https://registry.example/p.tgz',
        registrySlug: 'bge-official',
      };
      const event = new PluginInstalledEvent(
        {
          id: 'plugin-1',
          slug: 'acme.demo-sink',
          version: '1.2.3',
          category: 'FeedbackSink',
          scope: 'Server',
          enabled: false,
        },
        {
          provenance,
          grantedPermissions: [
            { slug: 'plugin.acme.demo-sink.send', required: true, consentScope: 'server', reason: 'Send digests' },
          ],
          advisoryCheck: advisoryCheck([]),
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
          pluginSlug: 'acme.demo-sink',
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
            advisoryCheck: advisoryCheck([]),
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

    it('persists an UpdateApproved row carrying granted permissions, the decisions it changed and the act (#1336, #1153)', async () => {
      const event = new PluginUpdateApprovedEvent(
        {
          id: 'plugin-1',
          slug: 'acme.demo-sink',
          version: '1.2.0',
          pendingVersion: '1.3.0',
          pendingStagingId: 'staging-1',
        },
        { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.3.0', pendingVersion: null, pendingStagingId: null },
        stagedProvenance,
        [{ slug: 'plugin.acme.demo-sink.send', required: true, consentScope: 'server', reason: 'Send digests' }],
        [
          {
            permissionSlug: 'plugin.acme.demo-sink.send',
            before: { status: PluginGrantStatus.Denied, decidedRiskLevel: RiskLevel.Low },
            after: { status: PluginGrantStatus.Granted, decidedRiskLevel: RiskLevel.Low },
          },
        ],
        'act-approve',
        null,
        initiatedAt,
      );

      emitter.emit(PluginEvent.UpdateApproved, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          pluginId: 'plugin-1',
          pluginSlug: 'acme.demo-sink',
          event: PluginLifecycleEventType.UpdateApproved,
          payload: expect.objectContaining({
            grantedPermissions: [
              { slug: 'plugin.acme.demo-sink.send', required: true, consentScope: 'server', reason: 'Send digests' },
            ],
            // A denial the approval overturned is recorded on the approval's
            // own row, as it stood and as the approval left it (#1153).
            changedDecisions: [
              {
                permissionSlug: 'plugin.acme.demo-sink.send',
                before: { status: PluginGrantStatus.Denied, decidedRiskLevel: RiskLevel.Low },
                after: { status: PluginGrantStatus.Granted, decidedRiskLevel: RiskLevel.Low },
              },
            ],
            actId: 'act-approve',
          }),
        }),
      );
    });

    // An absent finding list (npm not consulted) and an empty one (consulted,
    // nothing found) must stay apart once stored (#1095).
    it.each([
      ['no finding list', null],
      ['an empty finding list', []],
    ])('keeps %s apart in the Installed row (#1095)', async (_case, findings) => {
      emitter.emit(
        PluginEvent.Installed,
        new PluginInstalledEvent(
          {
            id: 'plugin-1',
            slug: 'acme.demo-sink',
            version: '1.2.3',
            category: 'FeedbackSink',
            scope: 'Server',
            enabled: false,
          },
          {
            provenance: stagedProvenance,
            grantedPermissions: [],
            advisoryCheck: advisoryCheck(findings),
            staticAnalysis: [],
            acknowledgedForbiddenImports: [],
            actId: 'act-install',
          },
          initiatedAt,
        ),
      );
      await flush();

      const payload = createdRow()['payload'] as { advisoryCheck: AdvisoryCheckRecord };
      expect(payload.advisoryCheck.findings).toEqual(findings);
    });

    it('records on an update activated as it was staged what the server admin accepted (#1095)', async () => {
      emitter.emit(
        PluginEvent.UpdateApproved,
        new PluginUpdateApprovedEvent(
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.2.0', pendingVersion: null, pendingStagingId: null },
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.3.0', pendingVersion: null, pendingStagingId: null },
          stagedProvenance,
          [],
          [],
          null,
          { acknowledgedForbiddenImports: ['child_process'], advisoryCheck: advisoryCheck([]) },
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()['payload']).toMatchObject({
        acknowledgedForbiddenImports: ['child_process'],
        advisoryCheck: advisoryCheck([]),
      });
    });

    it("leaves both to the staging's own row when an approval activates the update (#1095)", async () => {
      emitter.emit(
        PluginEvent.UpdateApproved,
        new PluginUpdateApprovedEvent(
          {
            id: 'plugin-1',
            slug: 'acme.demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 's-1',
          },
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.3.0', pendingVersion: null, pendingStagingId: null },
          stagedProvenance,
          [],
          [],
          'act-approve',
          null,
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()['payload']).toMatchObject({ acknowledgedForbiddenImports: null, advisoryCheck: null });
    });

    it("records the advisory check on the staged update's row (#1095)", async () => {
      emitter.emit(
        PluginEvent.UpdatePending,
        new PluginUpdatePendingEvent(
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.2.0', pendingVersion: null, pendingStagingId: null },
          {
            id: 'plugin-1',
            slug: 'acme.demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-1',
          },
          stagedProvenance,
          [],
          [],
          advisoryCheck([]),
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()['payload']).toMatchObject({ advisoryCheck: advisoryCheck([]) });
    });

    it('records which staging an approval answered, from the row before it was cleared (#357)', async () => {
      emitter.emit(
        PluginEvent.UpdateApproved,
        new PluginUpdateApprovedEvent(
          {
            id: 'plugin-1',
            slug: 'acme.demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-2',
          },
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.3.0', pendingVersion: null, pendingStagingId: null },
          stagedProvenance,
          [],
          [],
          null,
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
            slug: 'acme.demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-1',
          },
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.3.0', pendingVersion: null, pendingStagingId: null },
          stagedProvenance,
          [],
          [],
          'act-approve',
          null,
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
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.2.0', pendingVersion: null, pendingStagingId: null },
          {
            id: 'plugin-1',
            slug: 'acme.demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-1',
          },
          stagedProvenance,
          [],
          [],
          null,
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
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.2.0', pendingVersion: null, pendingStagingId: null },
          {
            id: 'plugin-1',
            slug: 'acme.demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-1',
          },
          stagedProvenance,
          [],
          [],
          null,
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
            slug: 'acme.demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-1',
          },
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.2.0', pendingVersion: null, pendingStagingId: null },
          [],
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          pluginId: 'plugin-1',
          pluginSlug: 'acme.demo-sink',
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
            slug: 'acme.demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-1',
          },
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.2.0', pendingVersion: null, pendingStagingId: null },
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
        { id: 'plugin-1', slug: 'acme.demo-sink', loadFailed: false, loadError: null },
        { id: 'plugin-1', slug: 'acme.demo-sink', loadFailed: true, loadError: 'entrypoint missing' },
        initiatedAt,
      );

      emitter.emit(PluginEvent.LoadFailed, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.LoadFailed,
          pluginSlug: 'acme.demo-sink',
          payload: { loadError: 'entrypoint missing' },
        }),
      );
    });

    it('records ExecutionModeChanged', async () => {
      // A server admin's override write (#197, #579): the row names the
      // plugin and carries the override as it was and as the write left it.
      const event = new PluginExecutionModeChangedEvent(
        { id: 'plugin-1', slug: 'acme.demo-sink', executionModeOverride: null },
        { id: 'plugin-1', slug: 'acme.demo-sink', executionModeOverride: PluginExecutionMode.InProcess },
        initiatedAt,
      );

      emitter.emit(PluginEvent.ExecutionModeChanged, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.ExecutionModeChanged,
          pluginId: 'plugin-1',
          pluginSlug: 'acme.demo-sink',
          scopeType: null,
          scopeId: null,
          manifestVersion: null,
          payload: { executionModeOverride: { before: null, after: PluginExecutionMode.InProcess } },
        }),
      );
    });

    it('records the labeled placeholder slug when the plugin row is gone (uninstall race)', async () => {
      const event = new PluginUnitSwitchedOffEvent(
        {
          scopeType: 'Household',
          before: { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-gone', enabled: true },
          after: { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-gone', enabled: false },
        },
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue(null);

      emitter.emit(PluginEvent.UnitSwitchedOff, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          pluginSlug: 'unknown',
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-1',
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

      emitter.emit(PluginEvent.UnitSwitchedOn, new UnmappedUnitEvent({ id: 'hp-9' }));
      await flush();

      expect(db.pluginLifecycleEvent.create).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No lifecycle identity mapping'));
      errorSpy.mockRestore();
    });

    // A consent act's configuration write rides its consent-unit row, so a
    // ConfigUpdated row only ever records a write outside an act (#1153).
    it('persists a household config write outside a consent act with Household scope and no act (#1153)', async () => {
      db.plugin.findUnique.mockResolvedValue({ slug: 'acme.demo-sink' } as Plugin);

      emitter.emit(
        PluginEvent.ConfigUpdated,
        new HouseholdPluginConfigUpdatedEvent(
          { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', config: {}, secrets: {} },
          {
            id: 'hp-1',
            householdId: 'household-1',
            pluginId: 'plugin-1',
            config: { webhookUrl: 'https://x' },
            secrets: {},
          },
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.ConfigUpdated,
          pluginId: 'plugin-1',
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-1',
          manifestVersion: null,
          payload: { actId: null },
        }),
      );
    });

    // A user's settings write is the user's twin of the household's: a row
    // at User scope with no act, and no reload, since the plugin reads a
    // unit's settings when it runs for that unit (#228).
    it('UserPluginConfigUpdatedEvent writes a User lifecycle row and publishes no reload (#228)', async () => {
      db.plugin.findUnique.mockResolvedValue({ slug: 'acme.demo-sink' } as Plugin);

      emitter.emit(
        PluginEvent.ConfigUpdated,
        new UserPluginConfigUpdatedEvent(
          { id: 'up-1', userId: 'user-1', pluginId: 'plugin-1', config: {}, secrets: {} },
          {
            id: 'up-1',
            userId: 'user-1',
            pluginId: 'plugin-1',
            config: { digestDay: 'monday' },
            secrets: { personalToken: '2026-12-05T10:00:00.000Z' },
          },
          initiatedAt,
        ),
      );
      await flush();

      expect(db.pluginLifecycleEvent.create).toHaveBeenCalledTimes(1);
      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.ConfigUpdated,
          pluginId: 'plugin-1',
          scopeType: PluginGrantScope.User,
          scopeId: 'user-1',
          manifestVersion: null,
          payload: { actId: null },
        }),
      );
      expect(configEvents.publish).not.toHaveBeenCalled();
    });

    it('persists a ReconsentRequested row with the outstanding slugs and manifest version (#1149)', async () => {
      const event = new HouseholdPluginReconsentRequestedEvent(
        { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', enabled: true },
        ['plugin|acme.demo-sink|update:calendar'],
        { manifestVersion: '1.3.0', pluginSlug: 'acme.demo-sink' },
        initiatedAt,
      );

      emitter.emit(PluginEvent.ReconsentRequested, event);
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({
          event: PluginLifecycleEventType.ReconsentRequested,
          pluginId: 'plugin-1',
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-1',
          manifestVersion: '1.3.0',
          payload: { outstandingPermissionSlugs: ['plugin|acme.demo-sink|update:calendar'] },
        }),
      );
    });

    it('persists a USER ReconsentRequested row with User scope coordinates — the class, not the routing key, is the scope (#1149)', async () => {
      const event = new UserPluginReconsentRequestedEvent(
        { id: 'up-1', userId: 'user-1', pluginId: 'plugin-1', enabled: true },
        ['read:user_digest'],
        { manifestVersion: '1.3.0', pluginSlug: 'acme.demo-sink' },
        initiatedAt,
      );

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
        db.plugin.findUnique.mockResolvedValue({ slug: 'acme.demo-sink' } as Plugin);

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
            pluginSlug: 'acme.demo-sink',
            scopeType: PluginGrantScope.Household,
            scopeId: 'household-1',
            manifestVersion: '1.2.0',
            payload: actPayload,
          }),
        );
      });

      it("persists a user act's ConsentRefused row with User scope and the act's outcome", async () => {
        db.plugin.findUnique.mockResolvedValue({ slug: 'acme.demo-sink' } as Plugin);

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
              before: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: false },
              after: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: true },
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
            pluginSlug: 'acme.demo-sink',
            scopeType: PluginGrantScope.Server,
            scopeId: null,
            manifestVersion: '1.2.0',
            payload: actPayload,
          }),
        );
      });

      it('persists a household switch-on no act caused with no manifest version and a null act id', async () => {
        db.plugin.findUnique.mockResolvedValue({ slug: 'acme.demo-sink' } as Plugin);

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
              before: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: true },
              after: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: false },
            },
            initiatedAt,
          ),
        );
        await flush();

        expect(createdRow()).toEqual(
          expect.objectContaining({
            event: PluginLifecycleEventType.UnitSwitchedOff,
            pluginId: 'plugin-1',
            pluginSlug: 'acme.demo-sink',
            scopeType: PluginGrantScope.Server,
            scopeId: null,
            manifestVersion: null,
            payload: { actId: null },
          }),
        );
      });

      it('persists an Updated row for a household unit with the activated version and an empty payload, reading no plugin row for the slug the event names (#1153)', async () => {
        emitter.emit(
          PluginEvent.Updated,
          new HouseholdPluginUpdatedEvent(
            householdUnit,
            { manifestVersion: '1.3.0', pluginSlug: 'acme.demo-sink' },
            initiatedAt,
          ),
        );
        await flush();

        expect(createdRow()).toEqual(
          expect.objectContaining({
            event: PluginLifecycleEventType.Updated,
            pluginId: 'plugin-1',
            pluginSlug: 'acme.demo-sink',
            scopeType: PluginGrantScope.Household,
            scopeId: 'household-1',
            manifestVersion: '1.3.0',
            payload: {},
          }),
        );
        // One activation emits this for every switched-on unit, so a lookup
        // per row would scale with the plugin's installs.
        expect(db.plugin.findUnique).not.toHaveBeenCalled();
      });

      it('persists an Updated row for a user unit with User scope coordinates', async () => {
        emitter.emit(
          PluginEvent.Updated,
          new UserPluginUpdatedEvent(userUnit, { manifestVersion: '1.3.0', pluginSlug: 'acme.demo-sink' }, initiatedAt),
        );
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
        slug: 'acme.demo-sink',
        lastUpdateCheckAt: new Date(),
        latestKnownVersion: '2.0.0',
        latestKnownChannel: PluginReleaseChannel.Stable,
        securityAdvisory: null,
        knownAdvisories: [],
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
        PluginEvent.UnitSwitchedOff,
        new PluginUnitSwitchedOffEvent(
          {
            scopeType: 'Server',
            before: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: true },
            after: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: false },
          },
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
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.2.0' },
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
          pluginSlug: 'acme.demo-sink',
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
        { id: 'plugin-1', slug: 'acme.demo-sink', config: { a: 1 }, secrets: {} },
        { id: 'plugin-1', slug: 'acme.demo-sink', config: { a: 2 }, secrets: {} },
        initiatedAt,
      );

      emitter.emit(PluginEvent.ConfigUpdated, event);
      await flush();

      expect(configEvents.publish).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
    });

    it('publishes the reload even when the provenance write fails — functional state over the record', async () => {
      db.pluginLifecycleEvent.create.mockRejectedValue(new Error('db down'));
      const event = new PluginConfigUpdatedEvent(
        { id: 'plugin-1', slug: 'acme.demo-sink', config: { a: 1 }, secrets: {} },
        { id: 'plugin-1', slug: 'acme.demo-sink', config: { a: 2 }, secrets: {} },
        initiatedAt,
      );

      emitter.emit(PluginEvent.ConfigUpdated, event);
      await flush();

      expect(configEvents.publish).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
    });

    it('publishes the slug alone for a change to secrets alone, which carries the same event (#581)', async () => {
      // The document is unchanged; only a secret's time moved. The reload
      // channel still fires, so every process reads the secret again, and the
      // message names the plugin, never a secret.
      const event = new PluginConfigUpdatedEvent(
        { id: 'plugin-1', slug: 'acme.demo-sink', config: { a: 1 }, secrets: {} },
        { id: 'plugin-1', slug: 'acme.demo-sink', config: { a: 1 }, secrets: { apiKey: '2026-12-05T10:00:00.000Z' } },
        initiatedAt,
      );

      emitter.emit(PluginEvent.ConfigUpdated, event);
      await flush();

      expect(configEvents.publish).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
    });

    it('records a settings event on the lifecycle row with its payload as it was, naming no secret (#581)', async () => {
      emitter.emit(
        PluginEvent.ConfigUpdated,
        new PluginConfigUpdatedEvent(
          { id: 'plugin-1', slug: 'acme.demo-sink', config: {}, secrets: {} },
          { id: 'plugin-1', slug: 'acme.demo-sink', config: {}, secrets: { apiKey: '2026-12-05T10:00:00.000Z' } },
          initiatedAt,
        ),
      );
      await flush();

      expect(createdRow()).toEqual(
        expect.objectContaining({ event: PluginLifecycleEventType.ConfigUpdated, payload: {} }),
      );
      expect(JSON.stringify(createdRow())).not.toContain('apiKey');
    });

    it('publishes a reload on uninstall so every process drops the tombstoned plugin’s snapshot', async () => {
      emitter.emit(
        PluginEvent.Uninstalled,
        new PluginUninstalledEvent({ id: 'plugin-1', slug: 'acme.demo-sink', version: '1.2.0' }, [], initiatedAt),
      );
      await flush();

      // The refresh finds a tombstone and evicts; without the message the
      // stale snapshot would live until the next backstop interval.
      expect(configEvents.publish).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
    });

    // An activation replaces the manifest, and with it the server secrets
    // the plugin is handed: a name it no longer declares is withheld, and a
    // new one is delivered, without waiting for the backstop (#581). An
    // update with nothing to consent to activates through the same event.
    it.each([
      ['an approved update', 'act-approve'],
      ['an update activated without approval', null],
    ])('publishes a reload when %s activates a new manifest (#581)', async (_case, actId) => {
      emitter.emit(
        PluginEvent.UpdateApproved,
        new PluginUpdateApprovedEvent(
          {
            id: 'plugin-1',
            slug: 'acme.demo-sink',
            version: '1.2.0',
            pendingVersion: '1.3.0',
            pendingStagingId: 's-1',
          },
          { id: 'plugin-1', slug: 'acme.demo-sink', version: '1.3.0', pendingVersion: null, pendingStagingId: null },
          stagedProvenance,
          [],
          [],
          actId,
          null,
          initiatedAt,
        ),
      );
      await flush();

      expect(configEvents.publish).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
    });

    it('does NOT publish for household-scope config updates sharing the routing key', async () => {
      const event = new HouseholdPluginConfigUpdatedEvent(
        { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', config: { a: 1 }, secrets: {} },
        { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', config: { a: 2 }, secrets: {} },
        initiatedAt,
      );
      db.plugin.findUnique.mockResolvedValue({ slug: 'acme.demo-sink' } as Plugin);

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
          PluginEvent.UnitSwitchedOff,
          new PluginUnitSwitchedOffEvent(
            {
              scopeType: 'Server',
              before: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: true },
              after: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: false },
            },
            initiatedAt,
          ),
        ),
      ).not.toThrow();
      await flush();
    });
  });
});
