import type { PluginConsentAct, PluginGrant } from '@bge/database';
import { PluginGrantStatus } from '@bge/database';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { ConsentActDecisionRecord, ConsentActOutcome, ConsentUnitChange } from '../events/consent-unit.events';
import {
  consentActEventKind,
  PluginConsentGivenEvent,
  PluginConsentRefusedEvent,
  PluginUnitSwitchedOnEvent,
} from '../events/consent-unit.events';

/** What a written consent act did to its unit besides deciding permissions. */
export interface ConsentActEffects {
  /** The act wrote the unit's configuration document. */
  readonly configWritten: boolean;

  /** The act refused a permission the manifest requires. */
  readonly requiredSetRefused: boolean;

  /** The act switched the unit off. */
  readonly switchedOff: boolean;
}

/** A consent act's one lifecycle event, before its kind is picked. */
export interface ConsentActEventInput {
  /** The unit enablement before and after the act, from one row, so its scope and snapshots agree. */
  readonly change: ConsentUnitChange;

  readonly outcome: ConsentActOutcome;

  /** The act switched the unit on: it is on now and was absent or off before. */
  readonly switchedOn: boolean;
}

/**
 * A consent act's outcome as its lifecycle event carries it (#1153). The
 * granted and refused lists are the consent decisions the act wrote, by
 * status, in the order it wrote them. A staged review writes only the
 * decisions it changes, so a kept answer is not listed; an active review also
 * lists unchanged answers, since their rows now name this act.
 */
export function consentActOutcome(
  act: PluginConsentAct,
  rows: readonly PluginGrant[],
  effects: ConsentActEffects,
): ConsentActOutcome {
  return {
    actId: act.id,
    actKind: act.kind,
    manifestVersion: act.manifestVersion,
    granted: decisionRecords(rows, PluginGrantStatus.Granted),
    refused: decisionRecords(rows, PluginGrantStatus.Denied),
    requiredSetRefused: effects.requiredSetRefused,
    switchedOff: effects.switchedOff,
    configWritten: effects.configWritten,
  };
}

/**
 * Emits a consent act's one lifecycle event (#1153), of the kind
 * `consentActEventKind` picks. Shared by the household and user act and the
 * server act, so the two cannot disagree on which event an act announces.
 * Runs after the commit and takes no lock.
 */
export function emitConsentActEvent(emitter: EventEmitter2, input: ConsentActEventInput, initiatedAt: Date): void {
  const { change, outcome } = input;
  const kind = consentActEventKind({ outcome, switchedOn: input.switchedOn });

  switch (kind) {
    case 'unit_switched_on': {
      emitter.emit(PluginUnitSwitchedOnEvent.eventName, new PluginUnitSwitchedOnEvent(change, outcome, initiatedAt));

      return;
    }

    case 'consent_refused': {
      emitter.emit(PluginConsentRefusedEvent.eventName, new PluginConsentRefusedEvent(change, outcome, initiatedAt));

      return;
    }

    case 'consent_given': {
      emitter.emit(PluginConsentGivenEvent.eventName, new PluginConsentGivenEvent(change, outcome, initiatedAt));

      return;
    }
  }
}

function decisionRecords(rows: readonly PluginGrant[], status: PluginGrantStatus): ConsentActDecisionRecord[] {
  return rows
    .filter((row) => row.status === status)
    .map((row) => ({ permissionSlug: row.permissionSlug, decidedRiskLevel: row.decidedRiskLevel }));
}
