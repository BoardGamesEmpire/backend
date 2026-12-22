import type { SystemActor } from '@bge/actor-context';
import { actorUserId, AuditContextService, MutationEvent } from '@bge/actor-context';
import type { PluginLifecycleEventType, Prisma } from '@bge/database';
import { DatabaseService, PluginGrantScope, ResourceType } from '@bge/database';
import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PluginConfigEventsService } from '../config/plugin-config-events.service';
import type { ConsentActOutcome, ConsentUnitRef } from '../events/consent-unit.events';
import {
  PluginConsentGivenEvent,
  PluginConsentRefusedEvent,
  PluginUnitSwitchedOffEvent,
  PluginUnitSwitchedOnEvent,
} from '../events/consent-unit.events';
import { PLUGIN_EVENT_TO_LIFECYCLE_TYPE } from '../events/plugin-lifecycle-event-type.map';
import type { HouseholdPluginSwitchSnapshot, UserPluginSwitchSnapshot } from '../events/plugin.events';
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

/**
 * Fallback actor for a lifecycle emission with no populated CLS scope.
 * Same philosophy as the audit pipeline's unattributed fallback: the row is
 * a provenance label, never an authorization input, so an attribution gap
 * must produce a labeled row rather than a dropped one.
 */
export const UNATTRIBUTED_LIFECYCLE_ACTOR: SystemActor = {
  kind: 'system',
  reason: 'unattributed-lifecycle-emission',
};

/** Routing key → persisted enum, keyed for string lookup at dispatch time. */
const LIFECYCLE_TYPE_BY_ROUTING_KEY: ReadonlyMap<string, PluginLifecycleEventType> = new Map(
  Object.entries(PLUGIN_EVENT_TO_LIFECYCLE_TYPE),
);

interface LifecycleRowIdentity {
  readonly manifestVersion: string | null;
  readonly payload: Record<string, unknown>;
  readonly pluginId: string;

  /** `null` when the event class does not carry the slug — resolved via DB lookup. */
  readonly pluginSlug: string | null;

  readonly scopeId: string | null;
  readonly scopeType: PluginGrantScope | null;
}

/**
 * The Phase B provenance listener (#59): persists one
 * `plugin_lifecycle_events` row per plugin lifecycle `MutationEvent`,
 * POST-COMMIT — the write happens at handle time, after the mutating
 * transaction has committed and emitted, consistent with the audit
 * pipeline. The narrow crash window between commit and row insertion is
 * accepted: this table is provenance, not authorization state
 * (`PluginGrant` rows remain the source of truth for ability resolution).
 *
 * Registered via `onAny`, NOT `@OnEvent('plugin.**')` — the emitters run
 * `wildcard: false` (see `AuditPersistenceListener`), so a wildcard
 * decorator would never fire. `onAny` also hands us the routing key, which
 * is the dispatch input for the lifecycle-type map. Plugin-EMITTED domain
 * events (`plugin.<slug>.*`) share the prefix but are not lifecycle
 * routing keys and fail the map lookup; arbitrary payloads on lifecycle
 * keys fail the `instanceof MutationEvent` guard.
 *
 * This listener additionally publishes the config-reload pub/sub message
 * when a SERVER-scope config update lands — publish-on-mutation with a
 * single publish site, so Phase C's admin surface commits + emits and gets
 * cross-process reload for free. The server's secrets snapshot refreshes on
 * the same message, and a change to secrets alone emits the same event, so
 * a rotation needs no publish of its own (#581). An update's activation
 * publishes too, since the new manifest decides which secrets are handed
 * over. Household and user settings updates do not publish (#228):
 * server-scope snapshots are unaffected, and a household's or a user's
 * settings and secrets are read from the database on every
 * `context.config.unit()` and `context.secrets.unit()` call, so nothing
 * reloads.
 *
 * The handler never throws into the emitter — a provenance failure must not
 * break the domain operation that produced the event.
 */
@Injectable()
export class PluginLifecycleListener implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(PluginLifecycleListener.name);

  constructor(
    private readonly emitter: EventEmitter2,
    private readonly db: DatabaseService,
    private readonly auditContext: AuditContextService,
    private readonly configEvents: PluginConfigEventsService,
  ) {}

  onModuleInit(): void {
    this.emitter.onAny(this.anyListener);
  }

  // Not onModuleDestroy: the server still takes requests then, and a lifecycle
  // change in that window would commit without its lifecycle event row (#673).
  onApplicationShutdown(): void {
    this.emitter.offAny(this.anyListener);
  }

  // Arrow property so `this` is bound for on/offAny registration.
  private readonly anyListener = (event: string | string[], payload: unknown): void => {
    const name = Array.isArray(event) ? event.join('.') : event;
    void this.handle(name, payload);
  };

  private async handle(routingKey: string, payload: unknown): Promise<void> {
    const lifecycleType = LIFECYCLE_TYPE_BY_ROUTING_KEY.get(routingKey);

    if (lifecycleType === undefined || !(payload instanceof MutationEvent)) {
      return;
    }

    try {
      await this.persist(lifecycleType, payload);
    } catch (err) {
      this.logger.error(
        `Lifecycle persistence failed for "${routingKey}" (${payload.subject} ${payload.subjectId}): ${
          err instanceof Error ? err.message : err
        }`,
      );
    }

    // Deliberately OUTSIDE the persistence try: the reload is functional
    // state, provenance is a record — a failed provenance row must not leave
    // other processes on a stale snapshot for up to a full backstop interval.
    // `publish` handles its own failures and never throws.
    if (payload instanceof PluginConfigUpdatedEvent) {
      await this.configEvents.publish({ slug: payload.after.slug });
    }

    // Uninstall rides the same channel: the refresh it triggers finds the
    // plugin uninstalled and drops the snapshots, which is how processes
    // other than the one that served the request stop holding an uninstalled
    // plugin's config and decrypted secrets (#581).
    if (payload instanceof PluginUninstalledEvent) {
      await this.configEvents.publish({ slug: payload.before.slug });
    }

    // An activation replaces the manifest, whose `config.server.secrets` is
    // what the secrets snapshot reveals: a secret it stopped declaring is
    // withheld, and one it added is handed over, without waiting for the
    // backstop (#581). An update activated without approval emits this event
    // too.
    if (payload instanceof PluginUpdateApprovedEvent) {
      await this.configEvents.publish({ slug: payload.after.slug });
    }
  }

  private async persist(lifecycleType: PluginLifecycleEventType, event: MutationEvent): Promise<void> {
    const identity = this.buildIdentity(event);

    // A wrong row is worse than a missing one here: the fallback would
    // record a unit enablement's id as the pluginId and 'unknown' as the slug —
    // corrupted provenance nothing downstream can detect. Refuse loudly
    // instead; the fix is always an identity branch for the new class.
    if (identity === null) {
      this.logger.error(
        `No lifecycle identity mapping for ${event.constructor.name} (subject ${event.subject}) — ` +
          'refusing to record a provenance row with wrong coordinates; add a buildIdentity branch for this class',
      );
      return;
    }

    const actor = this.auditContext.getActor() ?? UNATTRIBUTED_LIFECYCLE_ACTOR;
    const pluginSlug = identity.pluginSlug ?? (await this.resolveSlug(identity.pluginId));

    await this.db.pluginLifecycleEvent.create({
      data: {
        pluginId: identity.pluginId,
        pluginSlug,
        event: lifecycleType,
        actor: this.serialize(actor),
        actorKind: actor.kind,
        actorUserId: actorUserId(actor),
        correlationId: this.auditContext.getCorrelationId(),
        manifestVersion: identity.manifestVersion,
        scopeType: identity.scopeType,
        scopeId: identity.scopeId,
        payload: this.serialize(identity.payload),
        occurredAt: event.occurredAt,
      },
    });
  }

  /**
   * Per-class identity + context extraction. The class hierarchy is the
   * dispatch mechanism (several classes share routing keys, so
   * `instanceof` — not the key — is authoritative). Context fields
   * deliberately kept OFF the before/after snapshots by the event classes
   * (provenance, grants, findings, error detail) are recovered here into
   * the row's `payload`. Returns `null` for an event no branch claims and
   * the Plugin-subject fallback cannot honestly describe.
   */
  private buildIdentity(event: MutationEvent): LifecycleRowIdentity | null {
    if (event instanceof PluginInstalledEvent) {
      return {
        pluginId: event.after.id,
        pluginSlug: event.after.slug,
        scopeType: null,
        scopeId: null,
        manifestVersion: event.after.version,
        payload: {
          provenance: event.provenance,
          grantedPermissions: event.grantedPermissions,
          advisoryCheck: event.advisoryCheck,
          staticAnalysis: event.staticAnalysis,
          // Whether an admin waved a forbidden import through, and which
          // ones, is a question asked of this table directly — not one to
          // reconstruct from which findings can coexist with an install.
          acknowledgedForbiddenImports: event.acknowledgedForbiddenImports,
          // The InstallAccept act that holds what the server admin was shown (#1336).
          actId: event.actId,
        },
      };
    }

    // A consent act's one lifecycle event (#1153) carries the act's outcome:
    // which permissions it granted and refused, and whether it switched the
    // unit off or wrote its configuration. A switch no act caused records a
    // null act id and no manifest version. The unit, not the class, says the
    // scope, so the server's switch lands here too and never reaches the
    // Plugin-subject fallback below.
    if (
      event instanceof PluginConsentGivenEvent ||
      event instanceof PluginConsentRefusedEvent ||
      event instanceof PluginUnitSwitchedOnEvent
    ) {
      return {
        ...this.consentUnitIdentity(event.unit),
        manifestVersion: event.act?.manifestVersion ?? null,
        payload: event.act === null ? { actId: null } : this.consentActPayload(event.act),
      };
    }

    if (event instanceof PluginUnitSwitchedOffEvent) {
      return { ...this.consentUnitIdentity(event.unit), manifestVersion: null, payload: { actId: null } };
    }

    // An activation that left a switched-on unit owing nothing (#1153). The
    // class is the scope, as for the re-consent announcement it pairs with.
    if (event instanceof HouseholdPluginUpdatedEvent || event instanceof UserPluginUpdatedEvent) {
      return {
        ...this.unitEnablementIdentity(event.after, event.pluginSlug),
        manifestVersion: event.manifestVersion,
        payload: {},
      };
    }

    // A configuration write outside a consent act names none (#1153): an
    // act's own write rides its consent-unit event, so this row only ever
    // records a write through the unit lifecycle. The payload keeps the
    // `actId` key the consent-unit lifecycle events carry, so a reader asks
    // one question of every consent unit's lifecycle event.
    if (event instanceof HouseholdPluginConfigUpdatedEvent) {
      return {
        pluginId: event.after.pluginId,
        pluginSlug: null,
        scopeType: PluginGrantScope.Household,
        scopeId: event.after.householdId,
        manifestVersion: null,
        payload: { actId: null },
      };
    }

    // A user's own settings write, the household's twin (#228).
    if (event instanceof UserPluginConfigUpdatedEvent) {
      return {
        pluginId: event.after.pluginId,
        pluginSlug: null,
        scopeType: PluginGrantScope.User,
        scopeId: event.after.userId,
        manifestVersion: null,
        payload: { actId: null },
      };
    }

    // Re-consent announcements (#1149) share the plugin.re_consent_requested
    // routing key for household and user units alike; the class IS the
    // consent scope. The outstanding slugs are the durable "why" for the
    // review, read from here by the notification listener and the timeline,
    // never from a mutable column.
    if (event instanceof HouseholdPluginReconsentRequestedEvent || event instanceof UserPluginReconsentRequestedEvent) {
      return {
        ...this.unitEnablementIdentity(event.after, event.pluginSlug),
        manifestVersion: event.manifestVersion,
        payload: { outstandingPermissionSlugs: event.outstandingPermissionSlugs },
      };
    }

    if (event instanceof PluginLoadFailedEvent) {
      return {
        ...this.pluginRowIdentity(event.after),
        payload: { loadError: event.after.loadError },
      };
    }

    if (event instanceof PluginExecutionModeChangedEvent) {
      return {
        ...this.pluginRowIdentity(event.after),
        // The override as it was and as the write left it, null for none
        // (#197). The effective mode is never stored, so it isn't recorded.
        payload: {
          executionModeOverride: {
            before: event.before.executionModeOverride,
            after: event.after.executionModeOverride,
          },
        },
      };
    }

    if (event instanceof PluginUpdateCheckCompletedEvent) {
      return {
        ...this.pluginRowIdentity(event.after),
        payload: { updateAvailable: event.updateAvailable },
      };
    }

    if (event instanceof PluginUpdatePendingEvent) {
      return {
        ...this.pluginRowIdentity(event.after),
        payload: {
          pendingVersion: event.after.pendingVersion,
          // The staged plugin artifact's checksum, link and registry, under
          // the name install's row uses (#1096).
          provenance: event.provenance,
          // The staging's identity (#357), which approve and reject must
          // name: the same artifact staged twice has the same version and
          // checksum, so only this tells the two rows apart.
          stagingId: event.after.pendingStagingId,
          // What escalated and what the staging admin waved through — the
          // consent record for WHY approval was demanded.
          escalations: event.escalations,
          acknowledgedForbiddenImports: event.acknowledgedForbiddenImports,
          // Staging deletes the artifact's row, which held the check (#1095).
          advisoryCheck: event.advisoryCheck,
        },
      };
    }

    if (event instanceof PluginUpdateApprovedEvent) {
      return {
        ...this.pluginRowIdentity(event.after),
        // Approval is the consent act for the update's server checks, so this
        // one row is where its decisions' provenance lives (#1336): no
        // decision it writes gets a row of its own (#1153).
        payload: {
          // The staging this approval answered (#357); null when an update
          // with nothing to consent to activated as it was staged.
          stagingId: event.before.pendingStagingId,
          // The plugin's provenance follows its active version (#1096), so
          // this row says which plugin artifact became active.
          provenance: event.provenance,
          grantedPermissions: event.grantedPermissions,
          // The decisions it changed on rows that already stood, a durable
          // denial overturned or a risk re-stamped, as they stood and as it
          // left them (#1153).
          changedDecisions: event.changedDecisions,
          // The UpdateApprove act; null when nothing needed approval (#1336).
          actId: event.actId,
          // Held here only for an update that activated as it was staged: both
          // are null after an approval, whose staging has its own row (#1095).
          acknowledgedForbiddenImports: event.accepted?.acknowledgedForbiddenImports ?? null,
          advisoryCheck: event.accepted?.advisoryCheck ?? null,
        },
      };
    }

    if (event instanceof PluginUpdateRejectedEvent) {
      return {
        ...this.pluginRowIdentity(event.before),
        payload: {
          // The staging this rejection answered (#357); the row's columns are
          // cleared by now, so this is the only record of which one it was.
          stagingId: event.before.pendingStagingId,
          // The pre-consents deleted with it, by consent unit and with the act
          // that gave each (#1153). Their rows are gone, so this is the only
          // record of what went.
          deletedPreConsents: event.deletedPreConsents,
        },
      };
    }

    if (event instanceof PluginUninstalledEvent) {
      return {
        ...this.pluginRowIdentity(event.before),
        manifestVersion: event.before.version,
        // The units that had the plugin enabled at uninstall time. The
        // grant rows are purged and unit-config rows may be too, so this
        // row is the only durable record of who the removal affected —
        // the uninstall-announcement flow (#324) reads it from here.
        payload: { affectedUnits: event.affectedUnits },
      };
    }

    // The remaining Plugin-subject event (the server's ConfigUpdated): id +
    // slug live on whichever snapshot is non-null; no extra context payload.
    // Guarded on the subject: for any OTHER subject the snapshot's id is a
    // unit enablement's, and recording it as the pluginId is silent provenance
    // corruption — the caller refuses those loudly instead.
    if (event.subject !== ResourceType.Plugin) {
      return null;
    }

    // MutationEvent's constructor refuses an event with neither snapshot, so
    // the empty fallback is never taken; it gives the compiler a non-null
    // value (#1321).
    const snapshot: { readonly id?: unknown; readonly slug?: unknown } = event.after ?? event.before ?? {};

    return this.pluginRowIdentity({
      id: typeof snapshot.id === 'string' ? snapshot.id : event.subjectId,
      slug: typeof snapshot.slug === 'string' ? snapshot.slug : null,
    });
  }

  /**
   * A consent unit's row coordinates. The server's unit has no scope id, and
   * names the plugin's slug itself; a household or user unit's slug is
   * looked up.
   */
  private consentUnitIdentity(
    unit: ConsentUnitRef,
  ): Pick<LifecycleRowIdentity, 'pluginId' | 'pluginSlug' | 'scopeId' | 'scopeType'> {
    switch (unit.scopeType) {
      case 'Household':
        return {
          pluginId: unit.pluginId,
          pluginSlug: null,
          scopeType: PluginGrantScope.Household,
          scopeId: unit.householdId,
        };
      case 'User':
        return { pluginId: unit.pluginId, pluginSlug: null, scopeType: PluginGrantScope.User, scopeId: unit.userId };
      case 'Server':
        return {
          pluginId: unit.pluginId,
          pluginSlug: unit.pluginSlug,
          scopeType: PluginGrantScope.Server,
          scopeId: null,
        };
    }
  }

  /**
   * A household or user unit enablement's row coordinates, for the events
   * that carry the row itself rather than a consent unit: the re-consent
   * announcement and the update that left a unit owing nothing. Both come
   * from an activation, one per switched-on unit, and name the plugin's
   * slug, so no row of theirs reads the plugin row to find it (#1153).
   */
  private unitEnablementIdentity(
    unit: HouseholdPluginSwitchSnapshot | UserPluginSwitchSnapshot,
    pluginSlug: string,
  ): Pick<LifecycleRowIdentity, 'pluginId' | 'pluginSlug' | 'scopeId' | 'scopeType'> {
    const coordinates =
      'householdId' in unit
        ? this.consentUnitIdentity({ scopeType: 'Household', pluginId: unit.pluginId, householdId: unit.householdId })
        : this.consentUnitIdentity({ scopeType: 'User', pluginId: unit.pluginId, userId: unit.userId });

    return { ...coordinates, pluginSlug };
  }

  /**
   * An act's outcome as its row stores it (#1153). The manifest version has
   * its own column, so it stays out of the payload; the decided risk rides
   * each decision, read as it was when the person decided.
   */
  private consentActPayload(act: ConsentActOutcome): Record<string, unknown> {
    return {
      actId: act.actId,
      actKind: act.actKind,
      granted: act.granted,
      refused: act.refused,
      requiredSetRefused: act.requiredSetRefused,
      switchedOff: act.switchedOff,
      configWritten: act.configWritten,
    };
  }

  private pluginRowIdentity(snapshot: { readonly id: string; readonly slug: string | null }): LifecycleRowIdentity {
    return {
      pluginId: snapshot.id,
      pluginSlug: snapshot.slug,
      scopeType: null,
      scopeId: null,
      manifestVersion: null,
      payload: {},
    };
  }

  /**
   * Household and user unit events carry `pluginId` but not the slug; the table
   * denormalizes the slug so timelines stay readable after uninstall. A
   * missing row (uninstall race) records the labeled placeholder rather
   * than failing provenance.
   */
  private async resolveSlug(pluginId: string): Promise<string> {
    const row = await this.db.plugin.findUnique({ where: { id: pluginId }, select: { slug: true } });

    if (row === null) {
      this.logger.warn(`Plugin ${pluginId} not found while resolving slug for lifecycle row — recording placeholder`);
      return 'unknown';
    }

    return row.slug;
  }

  /**
   * JSON round-trip rather than a bare cast: guarantees the value is
   * serializable (Dates → ISO strings, undefined dropped) so the Prisma
   * write cannot fail on a non-JSON payload smuggled through `unknown`.
   */
  private serialize(value: unknown): Prisma.InputJsonValue {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- JSON.parse returns any; the stringify round trip in this line is what makes the value JSON, an in-process copy rather than outside data (#1322)
    return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
  }
}
