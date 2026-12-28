import type { PluginGrantScope, PluginGrantStatus, RiskLevel } from '@bge/database';
import type { OutboundDomainEntry, PluginConsentScopeValue } from '@boardgamesempire/plugin-manifest';

/**
 * Escalation vocabulary for the update comparison (#59 Phase C3).
 * Types only — `plugin.events.ts` carries these on the update-pending
 * payload, and the comparator produces them — so the shapes live in a
 * dependency-light file the same way plugin-analysis's `static-analysis.types.ts` does.
 */

export type UpdateEscalation =
  /** The next manifest requests a permission the active one does not. */
  | {
      readonly consentScope: PluginConsentScopeValue;
      readonly kind: 'new-permission';
      readonly required: boolean;
      readonly slug: string;
    }
  /** A permission requested by both versions flips `required: false → true`. */
  | {
      readonly consentScope: PluginConsentScopeValue;
      readonly kind: 'permission-promoted-to-required';
      readonly slug: string;
    }
  /**
   * A permission with an existing consent decision now carries a HIGHER
   * catalog risk than the one shown when the unit decided — the stored
   * `decidedRiskLevel` is the comparison baseline, never a reconstruction.
   * One per permission, consent scope and decided risk, however many units
   * decided it there (#1370).
   */
  | {
      readonly currentRiskLevel: RiskLevel;
      readonly decidedRiskLevel: RiskLevel;
      readonly kind: 'risk-escalated';
      readonly scopeType: PluginGrantScope;
      readonly slug: string;
    }
  /** A domain joins `network.outboundDomains`, or one that is there may use another port (#1332). */
  | { readonly domain: string; readonly kind: 'outbound-domain-added' }
  /**
   * `network.outboundDomains` newly takes a host from a server setting: the
   * plugin will reach whatever host the setting holds, which may have been
   * filled in for another purpose (#1293).
   */
  | { readonly kind: 'outbound-domain-setting-added'; readonly setting: string }
  /**
   * A permission requested by both versions changed which unit consents to
   * it. Not a widening or a narrowing but a DIFFERENT consent act: a
   * decision at `from` was made by a consent unit at a scope that no longer
   * owns it, and it is kept and confers nothing while the permission is
   * requested at `to` (#1152). At `to` the permission is consented by that
   * scope's units, and a decision kept there from an earlier manifest that
   * requested it at `to` counts again, with no act.
   */
  | {
      readonly from: PluginConsentScopeValue;
      readonly kind: 'consent-scope-changed';
      readonly required: boolean;
      readonly slug: string;
      readonly to: PluginConsentScopeValue;
    }
  /** A core model joins `storage.writesCore`. */
  | { readonly kind: 'writes-core-added'; readonly model: string }
  /**
   * While the plugin's update check is on, `updateCheck.url` names another host
   * or port, or one where there was none, so the server would contact an
   * address the server admin never agreed to (#1099).
   */
  | { readonly host: string; readonly kind: 'update-check-host-changed' };

/** The comparator's view of one manifest version — prepared by the update service from a validation result. */
export interface ManifestComparisonView {
  readonly checks: readonly {
    readonly canonicalSlug: string;
    readonly consentScope: PluginConsentScopeValue;
    readonly required: boolean;
  }[];

  readonly outboundDomains: readonly OutboundDomainEntry[];

  /** The host, with its port, `updateCheck.url` names; `null` when the manifest names none. */
  readonly updateCheckHost: string | null;

  readonly writesCore: readonly string[];
}

/** One existing grant row, reduced to the fields the comparison consumes. */
export interface GrantComparisonView {
  readonly decidedRiskLevel: RiskLevel;
  readonly permissionSlug: string;
  readonly scopeType: PluginGrantScope;
  readonly status: PluginGrantStatus;
}

export interface UpdateEscalationComparison {
  /**
   * Server-scope `Denied` rows on permissions the next manifest marks
   * required. Non-empty gates the update on approval, and approving it grants
   * each of them at today's risk, under the approval's consent act (#1336):
   * the server admin who approves a version that requires a permission
   * consents to it.
   */
  readonly deniedRequiredSlugs: readonly string[];

  readonly escalations: readonly UpdateEscalation[];

  /**
   * Household-scope slugs this update asks a unit to decide again: newly
   * required, promoted to required, risk-escalated above the risk the unit
   * consented under, or newly moved to household consent. A unit's answer
   * stamps the decision at today's risk (#59, #1149). Activation asks each
   * switched-on unit for everything it owes under the next manifest, which
   * takes in these and any permission an earlier update asked for that the
   * unit never answered (#1153); it keeps running on its existing grants.
   *
   * Named for re-consent rather than for `required` because risk escalation
   * qualifies regardless of the flag: consent given for a Low permission is
   * not consent for the Critical one it became. An optional slug is owed
   * only by units holding a `Granted` decision on it: a unit that never
   * decided it has nothing to re-consent to (#1369).
   */
  readonly householdReconsentSlugs: readonly string[];

  /**
   * True when activation needs the server admin's explicit approval: a new
   * server-consentable permission, a permission moving TO server consent, a
   * risk escalation on a SERVER-scope decision on a permission the next
   * manifest requires (an optional one waits for a review act and confers
   * nothing until then, #1336), an outbound-domain
   * broadening, a `writesCore` addition, a new update-check host while the
   * check is on, or a denied server-scope permission the next manifest
   * requires (`deniedRequiredSlugs`).
   *
   * Escalations belonging to a unit deliberately do NOT server-gate — their
   * consent is not the server admin's to give, and gating on them
   * would both ask the wrong principal and stall the update on a decision
   * that principal cannot make. Activation announces those to each unit as
   * re-consent it owes instead (#1149).
   */
  readonly serverGating: boolean;

  /**
   * Server-scope slugs whose catalog risk now exceeds the risk recorded on
   * their granted consent decision. Approval re-writes a required one at
   * today's risk, and one that reaches `Critical` joins what the Critical
   * confirmation expects. An optional one is left as it stands: approving
   * confers nothing through it, and a review act answers it (#1336).
   */
  readonly serverRiskEscalatedSlugs: readonly string[];

  /**
   * User-scope slugs a user must decide again — the exact user-scope mirror
   * of `householdReconsentSlugs` (#225): newly required, promoted to
   * required, risk-escalated above the risk the user consented under, or
   * newly moved to user consent. As for households, activation asks each
   * switched-on `UserPlugin` unit for everything it owes under the next
   * manifest, these among it (#1149, #1153), and it keeps running on its
   * existing grants. Users with no unit enablement are unaffected — no row
   * means not enabled, so there is nobody to tell. As for households, an
   * optional slug is owed only by users holding a `Granted` decision on it
   * (#1369).
   */
  readonly userReconsentSlugs: readonly string[];
}
