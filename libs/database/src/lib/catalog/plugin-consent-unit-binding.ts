import * as Mustache from 'mustache';
import type { RiskLevel } from '../client';
import { PluginGrantScope, ResourceType } from '../client';
import { UNIT_ID_COLUMNS } from '../generated/unit-id-columns';
import { riskCovers } from '../utils/risk-ordering';
import { isAttendanceOnly } from './attendance-only';
import { parseTemplate } from './catalog-guards';
import type { PermissionRuleColumns } from './catalog-reconcile-plan';
import { matchesCatalogRule } from './catalog-reconcile-plan';
import { PERMISSION_CATALOG } from './permission.catalog';
import { isPluginAdministration } from './plugin-administration';
import type { PermissionSeedDefinition } from './seed-definitions';

/** The decision scopes below server, where a single unit's consent decides. */
export type PluginUnitGrantScope = typeof PluginGrantScope.Household | typeof PluginGrantScope.User;

/**
 * The fixed-condition core permissions a unit may consent to although their
 * conditions name no unit (#591). Each reads only what anyone may already
 * see, so a plugin holding it on one unit's say-so reaches nothing that unit
 * could not show it. Reads only: a fixed-condition write reaches every
 * matching row install-wide. Declared eligibility (#226) replaces this list
 * when it lands.
 */
export const PLUGIN_UNIT_CONSENT_PUBLIC_READS: ReadonlySet<string> = new Set([
  'read:game:public',
  'read:game_collection:public',
  'read:media_object:public',
  'read:product:public',
  'read:job',
  'read:plugin:installed',
  'read:user:searchable',
  'read:user:profile:public',
  'read:event:public',
  'read:event_occurrence:public',
  'read:event_policy:public',
]);

/** The catalog's rule for each allowlisted read, which its row must still hold. */
const PUBLIC_READ_RULES = new Map<string, PermissionSeedDefinition>(
  PERMISSION_CATALOG.filter(({ slug }) => PLUGIN_UNIT_CONSENT_PUBLIC_READS.has(slug)).map(
    (definition) => [definition.slug, definition] as const,
  ),
);

/** The scope's own id: the variable a unit-scope template must name, and the model it is the id of. */
interface UnitId {
  readonly model: 'Household' | 'User';
  readonly variable: string;
}

const UNIT_ID: Readonly<Record<PluginUnitGrantScope, UnitId>> = {
  [PluginGrantScope.Household]: { variable: 'unit.householdId', model: 'Household' },
  [PluginGrantScope.User]: { variable: 'unit.userId', model: 'User' },
};

/**
 * What the plugin ability's render context supplies at each unit scope:
 * `AbilityFactory.createForPlugin` renders core templates against
 * `{ plugin: { id, slug }, unit }`. The factory spec pins this map to what
 * the factory actually renders, so the two cannot drift apart unnoticed.
 */
export const PLUGIN_UNIT_RENDER_VARIABLES: Readonly<Record<PluginUnitGrantScope, ReadonlySet<string>>> = {
  [PluginGrantScope.Household]: new Set(['plugin.id', 'plugin.slug', 'unit.scopeType', 'unit.householdId']),
  [PluginGrantScope.User]: new Set(['plugin.id', 'plugin.slug', 'unit.scopeType', 'unit.userId']),
};

/**
 * Why a refused permission binds nothing, for the consent seams' refusals and
 * warnings. One wording, so the seams that share the rule share its
 * explanation.
 */
export const CONSENT_UNIT_BINDING_REFUSAL =
  "its conditions do not restrict it to the consenting unit's own id, and it is not an allowlisted public " +
  'read, so nothing binds the conferred authority to the consenting unit';

/**
 * Whether a unit's consent can bind a core permission to that unit (#591):
 * the rule every consent seam applies below server scope, so the install and
 * update gates, the consent classification a consent act answers through
 * (#1150), and the ability read cannot disagree on what a household or a
 * user may consent to.
 *
 * A permission binds when its conditions restrict every row to the consenting
 * unit's own id (`unit.householdId` at Household scope, `unit.userId` at User
 * scope), and every variable they name is one the plugin render context
 * supplies at that scope. Restricting means an equality on the id that every
 * matching row must satisfy: `field: '{{ unit.householdId }}'` or
 * `field: { equals: ... }`, at the top level or inside `AND`, directly or
 * through an `is` or `some` relation filter. The equality must be on a column
 * that holds the id of the unit a row belongs to: a foreign key to
 * Household or User named `householdId`, `userId` or `ownerId`, or that
 * model's own `id` (#1138). Each field is judged against the model its filter is on,
 * the permission's subject at the top level and the related model under `is`
 * or `some`, as the generated `UNIT_ID_COLUMNS` records them (#994). Anything
 * else binds nothing:
 *
 * - No conditions: subject-wide authority, which only server consent confers.
 * - Fixed conditions, with no variable: every matching row install-wide. With
 *   `update:household:restore` (`{ deletedAt: { not: null } }`), one
 *   household's consent would let the plugin restore every deleted household.
 * - The id named anywhere else: under `OR` beside a fixed branch, under `NOT`,
 *   `not`, `isNot`, `every` or `none`, or behind a range or text operator. The
 *   variable is there, but rows outside the unit still match.
 * - The id on any other field: a text field, another model's own `id`, a
 *   column that holds the other unit's id, a foreign key that records who
 *   created, approved or borrowed a row rather than whose it is
 *   (`createdById`, #1138) or the relation such a key backs, from either
 *   side (`createdBy`, User's `eventsCreated`), or a field that holds an id
 *   by convention but has no foreign key. A row whose text is set to the id
 *   would match. So does a subject the schema has no model for (`all`, or a
 *   resource type such as Campaign), which has no id column at all.
 * - A section anywhere in the conditions, even one that leaves the id alone:
 *   a section can span fields or keys, and rendering it can drop the equality.
 * - A tag in any key. Keys render too, and `JSON.parse` keeps the last of two
 *   equal keys, so a rendered key can replace the id equality or choose the
 *   field the id is compared to.
 * - Another unit's id, a variable the context does not supply, or a template
 *   that does not parse: the rule would bind to the wrong unit, or the
 *   factory would refuse the plugin's whole ability.
 *
 * The {@link PLUGIN_UNIT_CONSENT_PUBLIC_READS} are the one exception, and
 * only while their row still holds the catalog's rule for the slug: the same
 * action, subject, fields, inversion and fixed conditions. An Admin-owned row
 * keeps its drift, and the plugin ability applies the row as stored, so the
 * slug alone proves nothing. A template added to one later is judged by the
 * rule above, so a row the factory would refuse fails here, for that
 * permission alone.
 */
export function bindsConsentUnit(
  permission: PermissionRuleColumns & { readonly slug: string },
  scope: PluginUnitGrantScope,
): boolean {
  const { variables, problems } = parseTemplate(permission.conditions);

  if (problems.length > 0) {
    return false;
  }

  if (variables.length === 0) {
    const catalogRule = PUBLIC_READ_RULES.get(permission.slug);

    return catalogRule !== undefined && matchesCatalogRule(catalogRule, permission);
  }

  const context = PLUGIN_UNIT_RENDER_VARIABLES[scope];

  return (
    variables.every((variable) => context.has(variable)) &&
    !hasSection(permission.conditions) &&
    !hasTemplatedKey(permission.conditions) &&
    restrictsToUnit(permission.conditions, UNIT_ID[scope], permission.subject)
  );
}

/**
 * Whether a permission is written against every resource type (`all`). No
 * consent decision confers one: consent refuses it outright, so a decided
 * permission carrying it changed after consent (#60).
 */
export function isWildcardSubject(permission: { readonly subject: string }): boolean {
  return permission.subject === 'all';
}

/**
 * Why no consent decision at a scope can confer a core permission as it
 * stands, risk aside, the first that applies:
 *
 * - `plugin-administration`: the permission administers plugins
 *   ({@link isPluginAdministration}). A plugin holding one could approve
 *   grants for itself.
 * - `attendance-only`: the permission is on a resource type only event
 *   attendance reaches (`isAttendanceOnly`, #1543). No plugin attends an
 *   event, and its ability denies the type after every allow.
 * - `play-note`: the permission is on play notes (#2011). A note is its
 *   author's own words, and no plugin reaches one: its ability denies the type
 *   after every allow, the consenting user's own notes included.
 * - `wildcard-subject`: the permission is written against every resource type
 *   ({@link isWildcardSubject}).
 * - `unit-unbound`: a household or user decision on a permission that unit's
 *   consent cannot bind to the unit ({@link bindsConsentUnit}).
 *
 * Consent refuses all five when it is given, so a decided permission carrying
 * one changed after consent: in a newer version of the server, or by the
 * Owner's edit (#772).
 */
export type ConsentRefusal =
  'attendance-only' | 'plugin-administration' | 'play-note' | 'unit-unbound' | 'wildcard-subject';

/**
 * What a consent decision does with a permission's risk: `stale-consent` when
 * the decision was made under a lower risk level than the permission carries
 * now (`riskCovers`), `confers` otherwise.
 */
export type ConsentRiskVerdict = 'confers' | 'stale-consent';

/** What a consent decision does with a core permission as it stands: a {@link ConsentRefusal}, or the risk's verdict. */
export type ConsentDecisionVerdict = ConsentRefusal | ConsentRiskVerdict;

/**
 * Why no consent decision at `scope` can confer the core permission, or `null`
 * when one can. It reads no risk, so it also answers whether the permission
 * can be granted at all (#1206). Server scope needs no unit binding: server
 * consent is server-wide authority.
 */
export function consentRefusal(
  permission: PermissionRuleColumns & { readonly slug: string },
  scope: PluginGrantScope,
): ConsentRefusal | null {
  if (isPluginAdministration(permission)) {
    return 'plugin-administration';
  }

  if (isAttendanceOnly(permission.subject)) {
    return 'attendance-only';
  }

  if (permission.subject === ResourceType.PlayNote) {
    return 'play-note';
  }

  if (isWildcardSubject(permission)) {
    return 'wildcard-subject';
  }

  if (scope !== PluginGrantScope.Server && !bindsConsentUnit(permission, scope)) {
    return 'unit-unbound';
  }

  return null;
}

/**
 * Whether a decision made at `decidedRiskLevel` still covers a permission
 * carrying `currentRiskLevel`. The whole rule for a declared permission, which
 * is enveloped to its plugin, and the last step for a core one.
 */
export function judgeConsentRisk(decidedRiskLevel: RiskLevel, currentRiskLevel: RiskLevel): ConsentRiskVerdict {
  return riskCovers(decidedRiskLevel, currentRiskLevel) ? 'confers' : 'stale-consent';
}

/**
 * Whether a granted consent decision confers a core permission as it stands:
 * {@link consentRefusal}, then {@link judgeConsentRisk}. Every reader of a
 * consent decision applies it, the plugin ability read (`PermissionsService`,
 * #60, #591), the permission catalog's count of the decisions an edit stops
 * conferring (#772) and the plugin runtime's consent standing (#1206), so they
 * cannot disagree. The rest is each caller's to settle first: that the
 * decision is granted, its plugin and unit serve, the plugin's active manifest
 * requests the permission, and the permission is not retired.
 */
export function judgeConsentDecision(
  permission: PermissionRuleColumns & { readonly riskLevel: RiskLevel; readonly slug: string },
  decision: { readonly decidedRiskLevel: RiskLevel; readonly scopeType: PluginGrantScope },
): ConsentDecisionVerdict {
  return (
    consentRefusal(permission, decision.scopeType) ?? judgeConsentRisk(decision.decidedRiskLevel, permission.riskLevel)
  );
}

/**
 * Whether the serialized conditions hold a section anywhere. The factory
 * renders the whole serialized object, so a section opened in one field and
 * closed in another can remove the id equality between them after the
 * structural read below accepted it. Any nested section sits inside a
 * top-level one, so the top level is enough. Called only on a template
 * `parseTemplate` already parsed.
 */
const hasSection = (conditions: unknown): boolean =>
  Mustache.parse(JSON.stringify(conditions)).some(([type]) => type === '#' || type === '^');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Whether a key at any depth opens a tag. `parseTemplate` refuses a delimiter
 * change, so every tag opens with `{{`. A tag that opens in a value and closes
 * in a key names JSON punctuation, which no render context supplies, so the
 * variable check has already refused it.
 */
const hasTemplatedKey = (value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.some(hasTemplatedKey);
  }

  return (
    isRecord(value) && Object.entries(value).some(([key, nested]) => key.includes('{{') || hasTemplatedKey(nested))
  );
};

/** A string that is the unit id tag and nothing else: no section, no surrounding text. */
const isUnitIdTag = (value: unknown, variable: string): boolean => {
  if (typeof value !== 'string') {
    return false;
  }

  try {
    const [token, ...rest] = Mustache.parse(value);

    return (
      token !== undefined && rest.length === 0 && (token[0] === 'name' || token[0] === '&') && token[1] === variable
    );
  } catch {
    return false;
  }
};

/**
 * Whether a `where` clause on `model` holds every row to the unit id: some
 * clause every row must satisfy is an equality on it, on a column of `model`
 * that holds that unit's id. Each key of a `where` must hold, and so must each
 * element of `AND`, so one such clause is enough. `OR`, `NOT` and every other
 * operator are left unread, because a row can match them without matching the
 * id. An `is` or `some` filter is judged against the model its relation points
 * to.
 *
 * Model and field names come from the permission row as stored, so every
 * lookup is an own-property check: a subject or a key such as `toString` or
 * `constructor` finds nothing and binds nothing.
 */
function restrictsToUnit(where: unknown, unitId: UnitId, model: string): boolean {
  if (!isRecord(where) || !Object.hasOwn(UNIT_ID_COLUMNS, model)) {
    return false;
  }

  const columns = UNIT_ID_COLUMNS[model];

  return Object.entries(where).some(([key, value]) => {
    if (key === 'AND') {
      return (Array.isArray(value) ? value : [value]).some((clause) => restrictsToUnit(clause, unitId, model));
    }

    if (key === 'OR' || key === 'NOT') {
      return false;
    }

    // `equals` binds only alone: beside `mode: 'insensitive'` Prisma sends it
    // as an unescaped ILIKE, which matches more than the one id (#994).
    const isIdEquality =
      isUnitIdTag(value, unitId.variable) ||
      (isRecord(value) && Object.keys(value).length === 1 && isUnitIdTag(value['equals'], unitId.variable));

    if (isIdEquality) {
      return columns[unitId.model].includes(key);
    }

    if (!isRecord(value) || !Object.hasOwn(columns.relations, key)) {
      return false;
    }

    const related = columns.relations[key];

    return restrictsToUnit(value['is'], unitId, related) || restrictsToUnit(value['some'], unitId, related);
  });
}
