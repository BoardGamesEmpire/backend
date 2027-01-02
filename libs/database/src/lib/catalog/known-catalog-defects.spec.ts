import { Action, Prisma, ResourceType, SystemRole } from '../client';
import {
  findEventSpanningGrants,
  findShorthandRelationConditions,
  findTemplateDefects,
  findUnboundedGrants,
  findUnconditionedGlobalGrants,
  findUnconditionedScopedGrants,
  findUnrenderableTemplateGrants,
} from './catalog-guards';
import { findReadsIgnoringReach, modelsWithField } from './catalog-read-ceilings';
import type { PermissionSlug } from './permission.catalog';
import { PERMISSION_CATALOG } from './permission.catalog';
import { ROLE_PERMISSION_CATALOG } from './role-permission.catalog';
import { KNOWN_TEMPLATE_VARIABLES, RENDER_CONTEXT_VARIABLES, ROLE_SCOPE } from './role.catalog';

/**
 * What the shipped catalog is known to contain, one ledger per guard in
 * `catalog-guards.ts`, pinned exactly in both directions and at EDGE
 * granularity: a role→permission pair a guard finds that is not listed fails
 * (a new one, or an old one reaching a new role), and a listed pair the guard
 * no longer finds fails too (it went away, delete the line). That second
 * direction is what keeps this file honest while #244 burns its ledger down —
 * a list that only grows is where defects go to be forgotten. #432 and #436
 * have already emptied theirs; those ledgers stay so the next instance of
 * either class is named at the guard rather than shipped.
 *
 * **One of these is an allowlist and the rest are defect ledgers**, and the
 * difference matters to anyone reading a long list here as a backlog. The
 * defect ledgers describe edges that should not exist and are measured by how
 * close to empty they are. `DECLARED_GLOBAL_STAFF_GRANTS` describes edges that
 * mostly SHOULD exist — install-wide reference data has no scope coordinate to
 * bind to — and is measured by whether every line was written on purpose. It
 * ratchets on additions; emptying it is not a goal (#244).
 *
 * The ledgers are typed on `PermissionSlug` and `SystemRole`, so a misspelt
 * entry is a compile error rather than a permanently "fixed" line.
 */

/**
 * Unconditioned permissions — no template variable, so nothing binds them to
 * the actor or the scope — granted through household- and event-scoped roles
 * and not held by `User`, so every holder has install-wide reach on the
 * subject. Keyed by slug because that is the unit a fix lands on: adding a
 * condition to the permission clears every role listed against it at once.
 * Emptied by #432, which bound all 27 to `{{ eventId }}` and moved their
 * household holders to `:household` variants. A new entry here is a new
 * defect, not a backlog.
 */
const UNCONDITIONED_SCOPED_GRANTS: Readonly<Partial<Record<PermissionSlug, readonly SystemRole[]>>> = {};

type Grant = readonly [slug: PermissionSlug, role: SystemRole];

/**
 * The allowlist's entries carry the AUTHORITY, not just the edge. What a
 * reviewer approved when they wrote a line is `action` on `subject` with no
 * conditions; if either changes under a listed slug the approval is stale, and
 * keying on the slug alone would let `update` on `MediaContribution` widen to
 * `manage` on `all` with every ledger still green — the precise escalation
 * `manage:content:moderate` already is.
 */
type DeclaredGrant = readonly [slug: PermissionSlug, role: SystemRole, action: Action, subject: ResourceType | 'all'];

/**
 * Global staff roles holding grants templated on `{{ householdId }}` or
 * `{{ eventId }}`: the `roles` pass supplies neither, so the grant rendered to
 * a clause matching nothing while every audit of `role_permissions` said staff
 * held it. Emptied by #244, which stopped deriving `Admin` from the whole
 * catalogue and gave staff an explicit unconditioned floor instead. A new line
 * here is a new defect, not a backlog.
 */
const INERT_STAFF_GRANTS: readonly Grant[] = [];

/**
 * Household roles holding grants templated on `{{ eventId }}`: the
 * `householdMember` pass supplies `householdId`, not `eventId`. Emptied by
 * #436, which moved every such grant to a `:household` variant bound through
 * the event's household. A new line here is a new defect, not a backlog.
 */
const INERT_HOUSEHOLD_EVENT_GRANTS: readonly Grant[] = [];

/**
 * Event roles holding a grant whose conditions never name the event. An event
 * role is rendered once per attendance, so such a clause comes out the same
 * from every event the actor attends and reaches their rows in all of them,
 * including events where their role holds no such grant. #458 bound the two
 * votes, the RSVP and the withdrawal to the event. Emptied by #567, which
 * bound `delete:event` to the event its host attends and took it from the
 * household roles (#168). A new line here is a new defect, not a backlog.
 */
const EVENT_SPANNING_GRANTS: readonly Grant[] = [];

/**
 * The DECLARED global staff grants: unconditioned permissions held by a global
 * role other than `User`, so they reach every row of their subject. Unlike the
 * ledgers above this one is an ALLOWLIST, and it is not expected to empty —
 * most of what it holds is correct, because install-wide reference data
 * (platforms, gateways, quotas, the audit log) has no scope coordinate for a
 * condition to bind to. Do not read a long list here as a backlog (#244).
 *
 * What it buys is the declaration. The ratchet runs both ways as above: an
 * unconditioned global grant the guard finds that is not listed fails as
 * `unlisted`, so a new one cannot arrive without someone writing the line; and
 * a listed grant the guard no longer finds fails as `fixed`, so retiring one
 * means deleting its line. `manage:content:moderate` is why the guard exists —
 * an unconditioned `manage` on `all` that made `Admin` and `Moderator`
 * functionally `Owner`, which neither other guard could see. It was listed here
 * rather than exempted, and #244 then retired it; its line is gone because the
 * ratchet demanded it, which is the mechanism working.
 */
const DECLARED_GLOBAL_STAFF_GRANTS: readonly DeclaredGrant[] = [
  // The wildcards, `subject: 'all'`. `manage:all` is the designed one and the
  // reason `Owner` exists. `read:public_content` is the only other one left,
  // and it is read-only: it gives the staff roles the cross-subject read a
  // triage role needs, and the read-widening that causes is #364/#365/#419's
  // subject rather than this guard's. A third, `manage:content:moderate`, was
  // a `manage` on `all` that made both staff roles functionally `Owner`; #244
  // retired it, and no `manage`-shaped wildcard may reach a staff role again
  // without a line here saying so.
  ['manage:all', SystemRole.Owner, Action.manage, 'all'],
  ['read:public_content', SystemRole.Admin, Action.read, 'all'],
  ['read:public_content', SystemRole.Moderator, Action.read, 'all'],

  // The staff floor (#244). Unconditioned on purpose and the only entries here
  // that are not install-wide subjects: a household HAS a scope coordinate, and
  // these grants deliberately ignore it so staff can act on a household they
  // are not a member of. That is the whole authority the retired wildcard used
  // to confer by accident, now five slugs wide instead of every slug wide, and
  // named where a reviewer can see it. All five are writes — staff reads come
  // from `read:public_content` above, so a read variant here would grant
  // nothing. Another, `update:household_role:transfer-ownership:administer`,
  // was declared here and then removed: no route performs an ownership
  // transfer for a non-member, so the ledger was vouching for a capability
  // that did not exist.
  //
  // Restore (#175) is listed here although it carries a condition, and that
  // is the guard working rather than a loophole: `{ deletedAt: { not: null } }`
  // names no template variable, so the guard counts it as unconditioned, and
  // it does reach every DELETED household on the install. The condition only
  // keeps it off the live ones.
  ['manage:household_member:administer', SystemRole.Admin, Action.manage, ResourceType.HouseholdMember],
  ['delete:household:administer', SystemRole.Admin, Action.delete, ResourceType.Household],
  ['update:household:restore:administer', SystemRole.Admin, Action.update, ResourceType.Household],
  ['delete:play:moderate', SystemRole.Admin, Action.delete, ResourceType.Play],
  ['delete:play:moderate', SystemRole.Moderator, Action.delete, ResourceType.Play],
  ['delete:play_log_entry:moderate', SystemRole.Admin, Action.delete, ResourceType.PlayLogEntry],
  ['delete:play_log_entry:moderate', SystemRole.Moderator, Action.delete, ResourceType.PlayLogEntry],
  // Shared notes only: the ability denies staff everyone else's private ones
  // after every grant, whatever this one says (#2011).
  ['delete:play_note:moderate', SystemRole.Admin, Action.delete, ResourceType.PlayNote],
  ['delete:play_note:moderate', SystemRole.Moderator, Action.delete, ResourceType.PlayNote],

  // Server-wide reference data: platforms, the stores digital copies are
  // bought from (#933), the games catalog and the gateways games are
  // imported through. There is no household or event these rows belong to, so
  // there is no coordinate a condition could bind them to — unconditioned is
  // the only shape they can take, and looking after them is what `Admin` is for.
  ['create:platform', SystemRole.Admin, Action.create, ResourceType.Platform],
  ['update:platform', SystemRole.Admin, Action.update, ResourceType.Platform],
  ['delete:platform', SystemRole.Admin, Action.delete, ResourceType.Platform],
  ['create:store', SystemRole.Admin, Action.create, ResourceType.Store],
  ['update:store', SystemRole.Admin, Action.update, ResourceType.Store],
  ['create:platform_game', SystemRole.Admin, Action.create, ResourceType.PlatformGame],
  ['update:platform_game', SystemRole.Admin, Action.update, ResourceType.PlatformGame],
  ['delete:platform_game', SystemRole.Admin, Action.delete, ResourceType.PlatformGame],
  ['create:data_gateway', SystemRole.Admin, Action.create, ResourceType.DataGateway],
  ['read:data_gateway', SystemRole.Admin, Action.read, ResourceType.DataGateway],
  ['update:data_gateway', SystemRole.Admin, Action.update, ResourceType.DataGateway],
  ['delete:data_gateway', SystemRole.Admin, Action.delete, ResourceType.DataGateway],
  ['update:game', SystemRole.Admin, Action.update, ResourceType.Game],
  ['update:game', SystemRole.Moderator, Action.update, ResourceType.Game],
  ['delete:game', SystemRole.Admin, Action.delete, ResourceType.Game],
  // The product catalog is server-wide reference data, as the games catalog is
  // (#1571).
  ['update:product', SystemRole.Admin, Action.update, ResourceType.Product],
  ['update:product', SystemRole.Moderator, Action.update, ResourceType.Product],
  ['delete:product', SystemRole.Admin, Action.delete, ResourceType.Product],

  // Operations surfaces, install-wide for the same reason: the audit log,
  // operator-set quota caps, the outbound-request policy, the plugin registry,
  // the server's settings and the operator's privacy policy are all
  // server-owned rows, and the server's logs are its own output (#876).
  ['read:audit_log', SystemRole.Admin, Action.read, ResourceType.AuditLog],
  ['read:audit_log', SystemRole.Moderator, Action.read, ResourceType.AuditLog],
  ['manage:server_log', SystemRole.Admin, Action.manage, ResourceType.ServerLog],
  ['read:quota', SystemRole.Admin, Action.read, ResourceType.Quota],
  ['manage:quota', SystemRole.Admin, Action.manage, ResourceType.Quota],
  ['read:safe_http_policy', SystemRole.Admin, Action.read, ResourceType.SafeHttpPolicy],
  ['read:safe_http_policy', SystemRole.Moderator, Action.read, ResourceType.SafeHttpPolicy],
  ['manage:safe_http_policy', SystemRole.Admin, Action.manage, ResourceType.SafeHttpPolicy],
  ['read:plugin', SystemRole.Admin, Action.read, ResourceType.Plugin],
  ['manage:plugin', SystemRole.Admin, Action.manage, ResourceType.Plugin],
  ['update:system_setting', SystemRole.Admin, Action.update, ResourceType.SystemSetting],
  ['manage:privacy_policy', SystemRole.Admin, Action.manage, ResourceType.PrivacyPolicy],
  ['manage:default_home_layout', SystemRole.Admin, Action.manage, ResourceType.DefaultHomeLayout],

  // The moderation queue. Reaching every row is the point of a queue — a
  // moderator who could only see their own household's reports could not
  // moderate. `delete:event:moderate` carries a standing TODO asking for
  // conditions "to validate moderator role and scope"; #244 answers it —
  // the grant is staff-only by assignment and unconditioned on purpose, and
  // this line is where that now says so.
  ['read:feedback_report', SystemRole.Admin, Action.read, ResourceType.FeedbackReport],
  ['read:feedback_report', SystemRole.Moderator, Action.read, ResourceType.FeedbackReport],
  ['delete:feedback_report', SystemRole.Admin, Action.delete, ResourceType.FeedbackReport],
  ['manage:feedback_report', SystemRole.Admin, Action.manage, ResourceType.FeedbackReport],
  ['read:feedback_sink_dispatch', SystemRole.Admin, Action.read, ResourceType.FeedbackSinkDispatch],
  ['read:feedback_sink_dispatch', SystemRole.Moderator, Action.read, ResourceType.FeedbackSinkDispatch],
  ['read:media_contribution', SystemRole.Admin, Action.read, ResourceType.MediaContribution],
  ['read:media_contribution', SystemRole.Moderator, Action.read, ResourceType.MediaContribution],
  ['update:media_contribution:moderate', SystemRole.Admin, Action.update, ResourceType.MediaContribution],
  ['update:media_contribution:moderate', SystemRole.Moderator, Action.update, ResourceType.MediaContribution],
  ['read:event', SystemRole.Admin, Action.read, ResourceType.Event],
  ['read:event', SystemRole.Moderator, Action.read, ResourceType.Event],
  ['delete:event:moderate', SystemRole.Admin, Action.delete, ResourceType.Event],
  ['delete:event:moderate', SystemRole.Moderator, Action.delete, ResourceType.Event],

  // The one `AnonymousUser` read that `User` does not also hold (#1076). Listed
  // for the reason restore is: `{ game: { is: { deletedAt: null, reach:
  // 'Public' } } }` names no template variable, so the guard counts it as
  // unconditioned, and it does reach every live Public game's platform games.
  // The condition keeps it off every other one. `User` reads them all through
  // the unconditioned `read:platform_game`, so it holds no copy that would
  // excuse this line.
  ['read:platform_game:public', SystemRole.AnonymousUser, Action.read, ResourceType.PlatformGame],
];

const edge = (slug: string, role: string) => `${slug} via ${role}`;

/**
 * The allowlist's comparable value. The authority is IN the key, not in the
 * detail: a detail string is only rendered for entries that fail as `unlisted`,
 * so an `action` or `subject` that moved under an already-listed slug would
 * never be compared against anything. In the key, widening one shows up as the
 * old line `fixed` and the new one `unlisted` — the loud failure this ledger
 * exists to produce.
 */
const declaredEdge = (slug: string, role: string, action: string, subject: string) =>
  `${edge(slug, role)} (${action} on ${subject})`;

/**
 * Both directions of the ratchet as one comparable value. `unlisted` is what
 * the guard found that nobody has claimed, each entry carrying the guard's
 * detail (which pass, which variable) so the failure names the whole defect;
 * `fixed` is what is claimed but no longer found. Either non-empty fails.
 */
function reconcile(found: ReadonlyMap<string, string>, listed: readonly string[]) {
  return {
    unlisted: [...found]
      .filter(([key]) => !listed.includes(key))
      .map(([key, detail]) => `${key} ${detail}`)
      .sort(),
    fixed: listed.filter((key) => !found.has(key)).sort(),
  };
}

describe('the shipped catalog', () => {
  const unconditionedGrants = Object.entries(UNCONDITIONED_SCOPED_GRANTS).flatMap(([slug, roles]) =>
    (roles ?? []).map((role) => edge(slug, role)),
  );
  const inertGrants = [...INERT_STAFF_GRANTS, ...INERT_HOUSEHOLD_EVENT_GRANTS].map(([slug, role]) => edge(slug, role));
  const eventSpanningGrants = EVENT_SPANNING_GRANTS.map(([slug, role]) => edge(slug, role));
  const declaredGlobalGrants = DECLARED_GLOBAL_STAFF_GRANTS.map(([slug, role, action, subject]) =>
    declaredEdge(slug, role, action, subject),
  );

  it('has no template that fails to parse, uses a token the factory refuses, or names a variable no context supplies', () => {
    expect(findTemplateDefects(PERMISSION_CATALOG, KNOWN_TEMPLATE_VARIABLES)).toEqual([]);
  });

  it('writes every relation in a condition with an operator, so an instance check can evaluate it', () => {
    // No ledger: the list this guard was written against went from twenty to
    // none in one change (#458), so a ledger would start and end empty. The
    // matcher an instance check runs throws on a shorthand relation, and the
    // check then refuses every holder of the grant.
    expect(findShorthandRelationConditions(PERMISSION_CATALOG)).toEqual([]);
  });

  it('conditions every AnonymousUser grant, whatever User holds', () => {
    // No ledger, like the template guard's: a floor grant with no condition is
    // never declared, only removed. The unconditioned-grant guards excuse any
    // slug `User` holds, and on the floor role that excuse is the danger: an
    // unconditioned read `User` holds would pass them and serve every row to
    // anyone with an anonymous session (#484).
    expect(findUnboundedGrants(PERMISSION_CATALOG, ROLE_PERMISSION_CATALOG, SystemRole.AnonymousUser)).toEqual([]);
  });

  it('reads no row past its reach through a grant every user or guest holds', () => {
    // No ledger: a read that ignores the reach its owner chose is never
    // declared, only fixed (#495). The subjects are the models whose rows
    // carry a `reach`, read from the generated client, so a model is covered
    // the moment it gains the column. Each must also be a subject, or a grant
    // on it would be named differently and pass unseen. A row whose reach is
    // its parent's, such as an event's occurrence, is not checked here: a new
    // unbounded read on it moves the read ceilings `known-read-ceilings.spec.ts`
    // pins.
    const reachSubjects = modelsWithField(Prisma, 'reach');
    const subjects: readonly string[] = Object.values(ResourceType);

    expect(reachSubjects.filter((model) => !subjects.includes(model))).toEqual([]);
    expect(
      findReadsIgnoringReach(
        PERMISSION_CATALOG,
        ROLE_PERMISSION_CATALOG,
        [SystemRole.User, SystemRole.AnonymousUser],
        reachSubjects,
      ),
    ).toEqual([]);
  });

  it('has no unconditioned grant on a scoped role — #432 emptied this ledger', () => {
    const found = findUnconditionedScopedGrants(
      PERMISSION_CATALOG,
      ROLE_PERMISSION_CATALOG,
      ROLE_SCOPE,
      SystemRole.User,
    );

    expect(
      reconcile(
        new Map(found.map(({ slug, role, scope }) => [edge(slug, role), `(${scope} pass, nothing to bind)`])),
        unconditionedGrants,
      ),
    ).toEqual({ unlisted: [], fixed: [] });
  });

  it('has exactly the known grants no pass can render — every one owned by #244', () => {
    const found = findUnrenderableTemplateGrants(
      PERMISSION_CATALOG,
      ROLE_PERMISSION_CATALOG,
      ROLE_SCOPE,
      RENDER_CONTEXT_VARIABLES,
    );

    expect(
      reconcile(
        new Map(
          found.map(({ slug, role, variables }) => [edge(slug, role), `(never renders ${variables.join(', ')})`]),
        ),
        inertGrants,
      ),
    ).toEqual({ unlisted: [], fixed: [] });
  });

  it('names the event in every grant an event role holds, bar the known lines', () => {
    const found = findEventSpanningGrants(PERMISSION_CATALOG, ROLE_PERMISSION_CATALOG, ROLE_SCOPE);

    expect(
      reconcile(
        new Map(
          found.map(({ slug, role }) => [edge(slug, role), "(reaches the actor's rows in every event they attend)"]),
        ),
        eventSpanningGrants,
      ),
    ).toEqual({ unlisted: [], fixed: [] });
  });

  it('has exactly the declared unconditioned grants on global staff roles — an allowlist, not a backlog', () => {
    const found = findUnconditionedGlobalGrants(
      PERMISSION_CATALOG,
      ROLE_PERMISSION_CATALOG,
      ROLE_SCOPE,
      SystemRole.User,
    );

    expect(
      reconcile(
        new Map(
          found.map(({ slug, role, action, subject }) => [
            declaredEdge(slug, role, action, subject),
            '(unconditioned, so it reaches every row of the subject)',
          ]),
        ),
        declaredGlobalGrants,
      ),
    ).toEqual({ unlisted: [], fixed: [] });
  });

  it('lists each known defect once, so a duplicate line cannot stand in for a fix', () => {
    expect(new Set(unconditionedGrants).size).toBe(unconditionedGrants.length);
    expect(new Set(inertGrants).size).toBe(inertGrants.length);
    expect(new Set(eventSpanningGrants).size).toBe(eventSpanningGrants.length);
    expect(new Set(declaredGlobalGrants).size).toBe(declaredGlobalGrants.length);
  });
});
