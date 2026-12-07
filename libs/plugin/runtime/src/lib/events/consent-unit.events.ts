import { MutationEvent } from '@bge/actor-context';
import type { HouseholdPlugin, Plugin, PluginConsentActKind, RiskLevel, UserPlugin } from '@bge/database';
import { ResourceType } from '@bge/database';
import { PluginEvent } from '@boardgamesempire/plugin-contract';
import type {
  HouseholdPluginSwitchSnapshot,
  PluginEnablementSnapshot,
  PluginSecretTimestamps,
  UserPluginSwitchSnapshot,
} from './plugin.events';

/**
 * Consent-unit events (#1153): what a consent act did to a consent unit, and
 * what a switch no act caused did to it. One family serves every consent
 * unit, the server's included, so the household, user and server switches
 * read the same on the timeline; the scope rides `unit`, not the class or
 * the routing key.
 *
 * Every switch-on, toggle and review emits exactly one of these, naming the
 * act; install's and update approval's acts ride `PluginInstalledEvent` and
 * `PluginUpdateApprovedEvent` instead. Either way an act emits nothing
 * else for its consent decisions, switches or configuration write: the act's
 * outcome rides the event, and each decision's own history stays on the act
 * and on the decision's `actId`.
 */

/**
 * Which consent unit an event concerns. The server's unit names the plugin's
 * slug, which the plugin row has, so its lifecycle row needs no lookup; a
 * household or user unit names the household or user it belongs to.
 */
export type ConsentUnitRef =
  | { readonly householdId: string; readonly pluginId: string; readonly scopeType: 'Household' }
  | { readonly pluginId: string; readonly pluginSlug: string; readonly scopeType: 'Server' }
  | { readonly pluginId: string; readonly scopeType: 'User'; readonly userId: string };

/**
 * A household's unit enablement as a consent-unit event carries it: its
 * switch, plus its settings document when the act wrote one, and its
 * plugin secrets by name and time when the act changed any (#581), never their
 * values. An act's write announces no settings event of its own, so this is
 * the only record of what it replaced and what it wrote (#1153).
 */
export type HouseholdConsentUnitSnapshot = HouseholdPluginSwitchSnapshot &
  Readonly<Partial<Pick<HouseholdPlugin, 'config'> & { secrets: PluginSecretTimestamps }>>;

/**
 * A user's unit enablement as a consent-unit event carries it: its switch,
 * plus its settings document and its plugin secrets' names and times when the
 * act wrote them, as a household's does (#228).
 */
export type UserConsentUnitSnapshot = UserPluginSwitchSnapshot &
  Readonly<Partial<Pick<UserPlugin, 'config'> & { secrets: PluginSecretTimestamps }>>;

/** The unit enablement an event is about: a household's, a user's, or the plugin row's for the server. */
export type ConsentUnitSnapshot = HouseholdConsentUnitSnapshot | PluginEnablementSnapshot | UserConsentUnitSnapshot;

/**
 * What an event did to one consent unit's enablement: its scope with the row
 * before and after, of that scope's own shape (#1153). The scope and the
 * snapshots arrive together, so an emitter cannot pair a household's scope
 * with the plugin row. `before` is `null` only on a household or user unit's
 * first switch-on, which creates the row; the server's row always exists. A
 * household's or user's snapshots carry `config` exactly when the act wrote
 * it, and `secrets` exactly when it changed any (#581, #228).
 */
export type ConsentUnitChange =
  | {
      readonly after: HouseholdConsentUnitSnapshot;
      readonly before: HouseholdConsentUnitSnapshot | null;
      readonly scopeType: 'Household';
    }
  | {
      readonly after: PluginEnablementSnapshot;
      readonly before: PluginEnablementSnapshot;
      readonly scopeType: 'Server';
    }
  | {
      readonly after: UserConsentUnitSnapshot;
      readonly before: UserConsentUnitSnapshot | null;
      readonly scopeType: 'User';
    };

/** One consent decision an act made: which permission, and the risk the person decided it under. */
export interface ConsentActDecisionRecord {
  readonly decidedRiskLevel: RiskLevel;
  readonly permissionSlug: string;
}

/** What a consent act did, as its lifecycle event carries it (#1153). */
export interface ConsentActOutcome {
  /** The consent act, whose record holds what the person was shown. */
  readonly actId: string;

  readonly actKind: PluginConsentActKind;

  /**
   * The act wrote the unit's configuration document; no separate
   * configuration event follows. The documents before and after ride the
   * event's household or user snapshots, so the audit log diffs them.
   */
  readonly configWritten: boolean;

  /** Every permission the act granted, with the risk it was granted under. */
  readonly granted: readonly ConsentActDecisionRecord[];

  /** The manifest version the act was decided against. */
  readonly manifestVersion: string;

  /** Every permission the act refused, with the risk it was refused under. */
  readonly refused: readonly ConsentActDecisionRecord[];

  /**
   * The act refused a permission the manifest requires, so the unit cannot
   * run. Today it always equals `switchedOff`, because a switch-on that
   * refuses or lacks a required permission records no act (#1150).
   */
  readonly requiredSetRefused: boolean;

  /** The act switched the unit off. */
  readonly switchedOff: boolean;
}

/** Each scope's unit enablement resource. */
const CONSENT_UNIT_SUBJECT = {
  Household: ResourceType.HouseholdPlugin,
  Server: ResourceType.Plugin,
  User: ResourceType.UserPlugin,
} as const satisfies Record<ConsentUnitRef['scopeType'], ResourceType>;

type ConsentUnitSubject = (typeof CONSENT_UNIT_SUBJECT)[ConsentUnitRef['scopeType']];

/** The unit a change concerns, read from the row after it. */
function consentUnitRef(change: ConsentUnitChange): ConsentUnitRef {
  switch (change.scopeType) {
    case 'Household':
      return { scopeType: 'Household', pluginId: change.after.pluginId, householdId: change.after.householdId };
    case 'Server':
      return { scopeType: 'Server', pluginId: change.after.id, pluginSlug: change.after.slug };
    case 'User':
      return { scopeType: 'User', pluginId: change.after.pluginId, userId: change.after.userId };
  }
}

/**
 * The kind of a consent act's one lifecycle event (#1153), picked in this
 * order: an act that switched the unit on is `unit_switched_on`, whatever it
 * refused; otherwise an act that refused any permission, a required one or
 * not, is `consent_refused`; otherwise `consent_given`. `requiredSetRefused`
 * is set only by a review that refuses a required permission, which switches
 * the unit off, and `refused` lists that permission too. Every kind lists both
 * the granted and the refused permissions, so the order loses nothing.
 */
export function consentActEventKind(input: {
  readonly outcome: ConsentActOutcome;
  readonly switchedOn: boolean;
}): 'consent_given' | 'consent_refused' | 'unit_switched_on' {
  if (input.switchedOn) {
    return 'unit_switched_on';
  }

  if (input.outcome.requiredSetRefused || input.outcome.refused.length > 0) {
    return 'consent_refused';
  }

  return 'consent_given';
}

/**
 * The shared shape of a consent-unit event. Its subject is the unit
 * enablement (`HouseholdPlugin`, `UserPlugin`, or `Plugin` for the server),
 * so the audit log diffs the switch, and `subjectId` is that row's id. A
 * first switch-on creates the household or user row, so `before` is `null`
 * exactly then.
 */
abstract class ConsentUnitEvent extends MutationEvent<HouseholdPlugin | Plugin | UserPlugin> {
  declare readonly before: ConsentUnitSnapshot | null;
  declare readonly after: ConsentUnitSnapshot;
  readonly subject: ConsentUnitSubject;
  readonly subjectId: string;

  /** The consent unit, read from the row after the change. */
  readonly unit: ConsentUnitRef;

  constructor(change: ConsentUnitChange, initiatedAt: Date) {
    super(change.before, change.after, initiatedAt);
    this.subject = CONSENT_UNIT_SUBJECT[change.scopeType];
    this.subjectId = change.after.id;
    this.unit = consentUnitRef(change);
  }
}

/** A consent act that refused nothing and did not switch the unit on (#1153). */
export class PluginConsentGivenEvent extends ConsentUnitEvent {
  static readonly eventName = PluginEvent.ConsentGiven;

  constructor(
    change: ConsentUnitChange,
    public readonly act: ConsentActOutcome,
    initiatedAt: Date,
  ) {
    super(change, initiatedAt);
  }
}

/**
 * A consent act that refused at least one permission and did not switch the
 * unit on (#1153). It is also the record of a review that switched the unit
 * off by refusing a required permission (`act.switchedOff`); no separate
 * switch-off event follows.
 */
export class PluginConsentRefusedEvent extends ConsentUnitEvent {
  static readonly eventName = PluginEvent.ConsentRefused;

  constructor(
    change: ConsentUnitChange,
    public readonly act: ConsentActOutcome,
    initiatedAt: Date,
  ) {
    super(change, initiatedAt);
  }
}

/**
 * The unit was switched on (#1153): by a consent act, which `act` names, or
 * by a switch no act caused, where `act` is null.
 */
export class PluginUnitSwitchedOnEvent extends ConsentUnitEvent {
  static readonly eventName = PluginEvent.UnitSwitchedOn;

  constructor(
    change: ConsentUnitChange,
    public readonly act: ConsentActOutcome | null,
    initiatedAt: Date,
  ) {
    super(change, initiatedAt);
  }
}

/**
 * The unit was switched off by something other than a consent act (#1153):
 * a person's switch, or the loader after a load failure. A consent act that
 * switches a unit off is {@link PluginConsentRefusedEvent}, so this event
 * carries no act.
 */
export class PluginUnitSwitchedOffEvent extends ConsentUnitEvent {
  static readonly eventName = PluginEvent.UnitSwitchedOff;

  constructor(change: ConsentUnitChange, initiatedAt: Date) {
    super(change, initiatedAt);
  }
}
