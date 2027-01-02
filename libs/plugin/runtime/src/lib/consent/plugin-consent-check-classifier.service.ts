import type { PluginUnit } from '@bge/actor-context';
import type { ConsentDecisionVerdict, Permission, PluginGrantScope, Prisma, RiskLevel } from '@bge/database';
import {
  CONSENT_UNIT_BINDING_REFUSAL,
  DatabaseService,
  grantScopeCoordinatesForUnit,
  judgeConsentDecision,
  judgeConsentRisk,
  PluginGrantStatus,
} from '@bge/database';
import type { NormalizedPermissionRequest } from '@boardgamesempire/plugin-manifest';
import { Injectable, Logger } from '@nestjs/common';
import { consentUngrantableCause } from '../grants/consent-grantability';
import { CONSENT_SCOPE_TO_GRANT_SCOPE } from '../grants/consent-scope.map';
import type {
  ClassifiedConsentCheck,
  ConsentCatalogPermission,
  ConsentCheckClassification,
  ConsentCheckDecision,
  ConsentManifestSource,
} from './consent-classification.types';
import { unitConsumesConsentScope } from './consent-classification.types';
import { presentedRiskLevel } from './presented-risk-level';

/**
 * Classifies manifest checks against a unit's `PluginGrant` rows AT EACH
 * CHECK'S DECIDING SCOPE: a server-consented check is answered by the Server
 * sentinel row, a household/user-consented one by the unit's own row — a row
 * at any other scope never matches, so a grant recorded by a principal that
 * does not own the check confers nothing here either.
 *
 * One rule, every consumer: `decideConsentCheck` below is the one
 * implementation of "does this check confer". The standing service (and
 * through it feature state and the inventory) and the consent presentation
 * read it through `classify`; activation's re-consent announcement applies the
 * same function to the rows it has already read (#1149). `pending` and
 * `denied` MUST mean the same thing on the consent screen, in the feature
 * answer and in who gets announced, or a unit is shown a decision surface that
 * disagrees with what its features report.
 *
 * The missing-row and risk rules here are the same ones the ability read path
 * applies when it intersects Granted rows (#60): a vanished catalog row means
 * the grant confers nothing (pending), including own-namespace rows — read fresh from
 * `PluginPermission` rather than assumed `Low`, the same defense-in-depth
 * the read path applies should a row ever violate the explicit-Low lock
 * on plugin-declared rows (#59).
 */
@Injectable()
export class PluginConsentCheckClassifier {
  private readonly logger = new Logger(PluginConsentCheckClassifier.name);

  constructor(private readonly db: DatabaseService) {}

  async classify(
    pluginId: string,
    unit: PluginUnit,
    checks: readonly NormalizedPermissionRequest[],
    options: ConsentClassifyOptions = {},
  ): Promise<ConsentCheckClassification> {
    const { source = 'active' } = options;
    const client = options.client ?? this.db;

    if (checks.length === 0) {
      return { decisions: new Map(), currentRiskBySlug: new Map() };
    }

    const addressable = checks.filter((check) => unitConsumesConsentScope(check.consentScope, unit));

    // Independent queries: grants over the addressable slugs only (other
    // axes' rows are not this unit's to read), catalog over every check.
    const [grants, catalog] = await Promise.all([
      addressable.length === 0
        ? []
        : client.pluginGrant.findMany({
            where: {
              pluginId,
              status: { in: [PluginGrantStatus.Granted, PluginGrantStatus.Denied] },
              OR: grantScopeCoordinatesForUnit(unit),
              permissionSlug: { in: addressable.map((check) => check.canonicalSlug) },
            },
            select: { permissionSlug: true, scopeType: true, status: true, decidedRiskLevel: true },
          }),
      this.loadCatalogState(client, pluginId, checks),
    ]);
    const grantByScopeAndSlug = new Map(grants.map((grant) => [`${grant.scopeType}|${grant.permissionSlug}`, grant]));

    const decisions = new Map<string, ClassifiedConsentCheck>();

    for (const check of addressable) {
      const decidingScope = CONSENT_SCOPE_TO_GRANT_SCOPE[check.consentScope];
      const grant = grantByScopeAndSlug.get(`${decidingScope}|${check.canonicalSlug}`);
      const currentRiskLevel = catalog.riskBySlug.get(check.canonicalSlug) ?? null;

      // Under a staged manifest, a declared permission has no catalog row
      // until activation creates it at the Low a declared row is locked to,
      // so a pre-consent is judged against that Low, as the consent surface
      // shows it. Under the active manifest a missing row confers nothing
      // (#1150).
      const declaredRiskLevel =
        source === 'staged' ? presentedRiskLevel(check.origin, currentRiskLevel) : currentRiskLevel;

      const { decision, cause } = this.decide(pluginId, check.canonicalSlug, {
        grant,
        judged: judgedPermission({
          corePermission: catalog.corePermissionsBySlug.get(check.canonicalSlug),
          decidingScope,
          declaredRiskLevel,
          origin: check.origin,
        }),
      });

      decisions.set(check.canonicalSlug, {
        decision,
        decidedRiskLevel: grant?.decidedRiskLevel ?? null,
        // Not marked stale when the grant cannot confer for structural
        // reasons: staleness says "re-consent fixes this", and it does not.
        staleRisk: cause === 'stale_risk',
        // A property of the permission and its deciding scope, so it is
        // reported whether or not a decision exists (#1150).
        ungrantable: consentUngrantableCause({
          check,
          decidingScope,
          corePermission: catalog.corePermissionsBySlug.get(check.canonicalSlug),
          catalogRisk: currentRiskLevel ?? undefined,
          source,
        }),
      });
    }

    return { decisions, currentRiskBySlug: catalog.riskBySlug };
  }

  /**
   * The shared rule, with the classifier's logging: a warning on each cause
   * that means the permission changed after consent, which an operator should
   * hear about, and a debug line for a vanished catalog row.
   */
  private decide(
    pluginId: string,
    canonicalSlug: string,
    input: ConsentCheckDecisionInput,
  ): ReturnType<typeof decideConsentCheck> {
    const result = decideConsentCheck(input);
    const { cause } = result;

    if (cause === 'wildcard_subject') {
      this.logger.warn(
        `Plugin ${pluginId} check '${canonicalSlug}' points at a permission whose subject drifted to the ` +
          `'all' wildcard after consent; reporting pending (the ability confers nothing)`,
      );
    } else if (cause === 'attendance_only_subject') {
      this.logger.warn(
        `Plugin ${pluginId} check '${canonicalSlug}' points at a permission on a type only event attendance ` +
          'reaches, which it was not on when consented to; reporting pending (the ability confers nothing, #1543)',
      );
    } else if (cause === 'play_note_subject') {
      this.logger.warn(
        `Plugin ${pluginId} check '${canonicalSlug}' points at a permission on play notes, which no plugin may ` +
          'reach and which it was not on when consented to; reporting pending (the ability confers nothing, #2011)',
      );
    } else if (cause === 'plugin_administration_permission') {
      this.logger.warn(
        `Plugin ${pluginId} check '${canonicalSlug}' is consented to, but it administers plugins, which no ` +
          'plugin may hold; reporting pending (the ability confers nothing)',
      );
    } else if (cause === 'unbound_unit_scope') {
      this.logger.warn(
        `Plugin ${pluginId} requested permission '${canonicalSlug}' is consented at unit scope, but ` +
          `${CONSENT_UNIT_BINDING_REFUSAL} — reporting pending (the ability confers nothing, #591)`,
      );
    } else if (cause === 'no_catalog_row') {
      this.logger.debug(`Plugin ${pluginId} check '${canonicalSlug}' has no catalog row; reporting pending`);
    }

    return result;
  }

  /**
   * Catalog state per canonical slug: current risk (core and own-namespace
   * rows from their respective catalogs) and the core rows themselves, which
   * the shared rule reads (`judgeConsentDecision`).
   */
  private async loadCatalogState(
    client: ConsentReadClient,
    pluginId: string,
    checks: readonly NormalizedPermissionRequest[],
  ): Promise<{
    corePermissionsBySlug: Map<string, ConsentCorePermission>;
    riskBySlug: Map<string, RiskLevel>;
  }> {
    const coreSlugs = checks.filter((check) => check.origin === 'core').map((check) => check.canonicalSlug);
    const ownSlugs = checks.filter((check) => check.origin === 'plugin').map((check) => check.canonicalSlug);

    const [corePermissions, ownPermissions] = await Promise.all([
      coreSlugs.length > 0
        ? client.permission.findMany({
            // A retired row (#235) reads as vanished, exactly as the ability
            // path reads it: the grant confers nothing, so the check is pending.
            where: { slug: { in: coreSlugs }, retiredAt: null },
            select: {
              slug: true,
              riskLevel: true,
              action: true,
              subject: true,
              fields: true,
              conditions: true,
              inverted: true,
            },
          })
        : [],
      ownSlugs.length > 0
        ? client.pluginPermission.findMany({
            where: { pluginId, slug: { in: ownSlugs } },
            select: { slug: true, riskLevel: true },
          })
        : [],
    ]);

    return {
      riskBySlug: new Map(
        [...corePermissions, ...ownPermissions].map((permission) => [permission.slug, permission.riskLevel] as const),
      ),
      corePermissionsBySlug: new Map(corePermissions.map((permission) => [permission.slug, permission] as const)),
    };
  }
}

/** What the classifier reads through: the request's database, or a transaction a caller holds open (#1150). */
export type ConsentReadClient = Prisma.TransactionClient | DatabaseService;

export interface ConsentClassifyOptions {
  /** Read through this client, so a consent act's transaction sees its own writes. Default: the service's database. */
  readonly client?: ConsentReadClient;

  /**
   * Which manifest the requested permissions come from. A staged manifest's
   * new declared permission has no catalog row until activation creates it,
   * and is still grantable. Default `active`.
   */
  readonly source?: ConsentManifestSource;
}

/** A core permission row as the shared rule judges it: its rule columns and today's risk. */
export type ConsentCorePermission = ConsentCatalogPermission & Pick<Permission, 'riskLevel'>;

/**
 * The permission a consent decision is judged against (#1206): a live core
 * row at the check's deciding scope, a declared permission at the risk it is
 * judged at, or no row at all, which confers nothing.
 */
export type JudgedPermission =
  | {
      readonly decidingScope: PluginGrantScope;
      readonly kind: 'core';
      readonly permission: ConsentCorePermission;
    }
  | { readonly kind: 'declared'; readonly riskLevel: RiskLevel }
  | { readonly kind: 'missing' };

/**
 * The permission a check's decision is judged against, read the same way
 * wherever the rule runs. A core check needs its live row; a declared one
 * needs the risk it is judged at, which `null` leaves missing.
 */
export function judgedPermission(input: {
  readonly corePermission: ConsentCorePermission | undefined;
  readonly decidingScope: PluginGrantScope;
  readonly declaredRiskLevel: RiskLevel | null;
  readonly origin: NormalizedPermissionRequest['origin'];
}): JudgedPermission {
  if (input.origin === 'plugin') {
    return input.declaredRiskLevel === null
      ? { kind: 'missing' }
      : { kind: 'declared', riskLevel: input.declaredRiskLevel };
  }

  return input.corePermission === undefined
    ? { kind: 'missing' }
    : { kind: 'core', permission: input.corePermission, decidingScope: input.decidingScope };
}

export interface ConsentCheckDecisionInput {
  /** The row at the check's deciding scope, `Granted` or `Denied`; `undefined` when none exists. */
  readonly grant: { readonly decidedRiskLevel: RiskLevel; readonly status: PluginGrantStatus } | undefined;

  readonly judged: JudgedPermission;
}

/**
 * Why a check does not confer, when it does not. `null` for a conferring
 * check.
 */
export type ConsentCheckNonConferringCause =
  | 'no_row'
  | 'denied'
  | 'wildcard_subject'
  | 'attendance_only_subject'
  | 'play_note_subject'
  | 'plugin_administration_permission'
  | 'unbound_unit_scope'
  | 'no_catalog_row'
  | 'stale_risk';

/** The cause each shared verdict reports as. Keyed by every verdict, so a new one fails to compile until it has a cause. */
const CAUSE_OF_VERDICT: Readonly<Record<Exclude<ConsentDecisionVerdict, 'confers'>, ConsentCheckNonConferringCause>> = {
  'attendance-only': 'attendance_only_subject',
  'plugin-administration': 'plugin_administration_permission',
  'play-note': 'play_note_subject',
  'stale-consent': 'stale_risk',
  'unit-unbound': 'unbound_unit_scope',
  'wildcard-subject': 'wildcard_subject',
};

/**
 * The one rule for "does this check confer" (#1149), pure so that every
 * reader applies it to rows it has already loaded. `Denied` is durable
 * refusal. A missing row, a vanished catalog row, and every verdict of the
 * shared rule but `confers` are `pending`: the decision (or re-decision) has
 * not been made, and the ability confers nothing for them. A core permission
 * takes `judgeConsentDecision`, the rule the plugin ability read and the
 * permission catalog's count apply (#1206); a declared one, enveloped to its
 * plugin, takes the risk check alone, read fresh from `PluginPermission`
 * rather than assumed `Low` (#59).
 */
export function decideConsentCheck(input: ConsentCheckDecisionInput): {
  readonly cause: ConsentCheckNonConferringCause | null;
  readonly decision: ConsentCheckDecision;
} {
  const { grant, judged } = input;

  if (!grant) {
    return { decision: 'pending', cause: 'no_row' };
  }

  if (grant.status === PluginGrantStatus.Denied) {
    return { decision: 'denied', cause: 'denied' };
  }

  if (judged.kind === 'missing') {
    return { decision: 'pending', cause: 'no_catalog_row' };
  }

  const verdict =
    judged.kind === 'core'
      ? judgeConsentDecision(judged.permission, {
          decidedRiskLevel: grant.decidedRiskLevel,
          scopeType: judged.decidingScope,
        })
      : judgeConsentRisk(grant.decidedRiskLevel, judged.riskLevel);

  return verdict === 'confers'
    ? { decision: 'granted', cause: null }
    : { decision: 'pending', cause: CAUSE_OF_VERDICT[verdict] };
}
