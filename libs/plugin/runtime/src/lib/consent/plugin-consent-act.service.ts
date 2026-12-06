import { AuditContextService } from '@bge/actor-context';
import type {
  HouseholdPlugin,
  JudgedSecretSets,
  Plugin,
  PluginConsentAct,
  PluginGrant,
  PluginScope,
  PluginUnitCoordinates,
  Prisma,
  UserPlugin,
} from '@bge/database';
import {
  DatabaseService,
  loadJudgedSecretNames,
  lockLiveHousehold,
  PluginConsentActKind,
  PluginGrantScope,
} from '@bge/database';
import type { PluginManifestValidationResult, PluginSecretDeclaration } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PluginConfigValidationError } from '../config/config-schema.errors';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { isSameConfigDocument } from '../config/same-config-document';
import { settingsSchemaTargetOf, writableSettingsSchemaTargetOf } from '../config/settings-part';
import type { ConsentUnitChange } from '../events/consent-unit.events';
import { householdSwitchSnapshot, userSwitchSnapshot } from '../events/plugin-event-snapshots';
import type { PluginSecretTimestamps } from '../events/plugin.events';
import { PluginGrantAuthorityService } from '../grants/plugin-grant-authority.service';
import { activeManifestOf } from '../manifest/active-manifest';
import { revalidateStoredManifest } from '../manifest/stored-manifest';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN } from '../plugin-module.options';
import type { PluginSecretStatus } from '../secrets/plugin-secret.service';
import { PluginSecretService } from '../secrets/plugin-secret.service';
import type { PluginSecretChanges } from '../secrets/sent-secrets';
import { secretNamesAfter, secretTimestampsOf, sentSecretChanges } from '../secrets/sent-secrets';
import { assertHouseholdAdmin } from '../units/household-admin-assertion';
import { assertHeldConfigSatisfiesGate } from '../units/household-config-gate';
import { assertHouseholdSurface, loadLivingPlugin } from '../units/living-plugin';
import { assertServerSettingsAdmitSwitchOn } from '../units/server-settings-gate';
import {
  PluginUnitAuthorityError,
  PluginUnitHouseholdNotFoundError,
  PluginUnitManifestError,
  PluginUnitPluginNotFoundError,
  PluginUnitPluginTombstonedError,
} from '../units/unit.errors';
import { consentActOutcome, emitConsentActEvent } from './consent-act-event';
import { planConsentAct } from './consent-act-plan';
import type { ConsentManifestSource } from './consent-classification.types';
import { unitOwnsConsentScope } from './consent-classification.types';
import { decisionsStand, decisionStands } from './consent-decision-stands';
import {
  PluginConsentActNoUserScopeError,
  PluginConsentActStaleError,
  PluginConsentActUnitOffError,
} from './plugin-consent-act.errors';
import type { ConsentActAnswer, ConsentActKind, ConsentActUnit } from './plugin-consent-act.types';
import { PluginConsentCheckClassifier } from './plugin-consent-check-classifier.service';
import { writeConsentAct } from './write-consent-act';

export interface ConsentActInput {
  /** The acting user: a household admin for a household unit, the user themself for a user unit. Verified here. */
  readonly actorId: string;

  readonly answers: readonly ConsentActAnswer[];
  readonly locale?: string;
  readonly manifestSha256: string;
  readonly slug: string;
  readonly unit: ConsentActUnit;
}

export interface SwitchOnInput extends ConsentActInput {
  /** Household units only. Validated against the active `config.household` schema and written with the switch-on. */
  readonly config?: Record<string, unknown>;

  /**
   * Household units only (#581). The household's plugin secrets, by name: a
   * string sets one, `null` clears it, and a name left out is unchanged.
   * Validated against the active `config.household` part's declarations and
   * written with the switch-on.
   */
  readonly secrets?: Readonly<Record<string, unknown>>;
}

export interface ConsentActResult {
  /** Null when the act would have changed nothing: no act, no event (ADR 0002). */
  readonly act: PluginConsentAct | null;

  readonly changed: boolean;

  /**
   * Each plugin secret the active manifest declares for the unit's kind, with
   * whether it is set and since when, never a value (#581): what a response
   * that shows the unit's settings lists beside them.
   */
  readonly secrets: readonly PluginSecretStatus[];

  /**
   * A review refuses a required permission, so the unit is switched off: by
   * this act, or already, when the unit was off and the denial stood before
   * the review arrived (`changed` is then false).
   */
  readonly switchedOff: boolean;

  readonly unit: HouseholdPlugin | UserPlugin;
}

type UnitEnablement = HouseholdPlugin | UserPlugin;

/** What an act that switches no unit on judges no secrets with. */
const NO_SECRET_SETS: JudgedSecretSets = { householdSecrets: new Set<string>(), serverSecrets: new Set<string>() };

/** The manifest the act's sha names, as the request first read it. */
interface NamedManifest {
  /** The ACTIVE manifest, which a staged review's answers are judged against too. */
  readonly active: PluginManifestValidationResult;

  readonly source: ConsentManifestSource;
  readonly validated: PluginManifestValidationResult;
  readonly version: string;
}

/** The columns `claimPluginForAct` reads under the plugin row's share lock. */
interface ConsentActClaimRow {
  readonly config: Prisma.JsonValue;
  readonly installed_sha256: string;
  readonly pending_sha256: string | null;
  readonly pending_staging_id: string | null;
  readonly scope: PluginScope;
  readonly uninstalled_at: Date | null;
}

/** A household's set plugin secrets by name and time, before and after the act wrote the ones it sent (#581). */
interface SecretTimesWritten {
  readonly after: PluginSecretTimestamps;
  readonly before: PluginSecretTimestamps;
}

/** What a written act did to its unit enablement besides leaving it as `unit`. */
interface UnitEffects {
  readonly configWritten: boolean;

  /**
   * The household's set secrets by name and time before the act changed
   * them (#581). Null when the act changed no secret: it sent none, or only
   * clears of secrets that are not set. The times after come from the status
   * read that ends the act's transaction.
   */
  readonly secretsBefore: PluginSecretTimestamps | null;

  readonly switchedOff: boolean;
}

type ActOutcome =
  | { readonly changed: false; readonly switchedOff: boolean; readonly unit: UnitEnablement }
  | (UnitEffects & {
      readonly act: PluginConsentAct;
      readonly changed: true;

      /** The act refused a permission the manifest requires, which is what switched the unit off. */
      readonly requiredSetRefused: boolean;

      /** Every decision's row the act wrote, in the order it wrote them: what its event lists. */
      readonly rows: readonly PluginGrant[];

      readonly unit: UnitEnablement;
      readonly unitBefore: UnitEnablement | null;
    });

/**
 * The consent act writer (#1150): a household or user switches a plugin on,
 * toggles one optional requested permission, or reviews what an update left
 * outstanding, each as ONE recorded consent act. One transaction claims the
 * plugin row on the named manifest's sha, writes the act, the consent
 * decisions it carries and the unit enablement, and the act's one lifecycle
 * event goes out after it commits (#1153).
 *
 * Its transaction takes, in this order: the household row, shared (#548); the
 * plugin row, shared, on the sha the act names; the consent decisions, in
 * permission order; the unit enablement; then the household's plugin secrets
 * a switch-on sends, in name order (#581). Two acts on one unit are not ordered
 * against each other (#1152). Each judges against the rows it reads and writes
 * by upsert, so the later write wins on each permission, the later switch-on
 * updates the unit enablement the earlier one created, and both acts stay on
 * record. The sha the claim compares is what keeps an act from landing on a
 * manifest that moved under it.
 *
 * Every writer that holds the plugin row shared takes the rows after it in
 * one order, so two acts wait on each other rather than deadlock. Should
 * Postgres still pick one as a deadlock victim, nothing here retries it: the
 * API answers 409 `TRANSACTION_DEADLOCK` with `fields.retryable: true`
 * (`TransactionDeadlockInterceptor`), and the client sends the act again.
 */
@Injectable()
export class PluginConsentActService {
  constructor(
    private readonly db: DatabaseService,
    private readonly classifier: PluginConsentCheckClassifier,
    private readonly authority: PluginGrantAuthorityService,
    private readonly configSchema: PluginConfigSchemaService,
    private readonly secretStore: PluginSecretService,
    private readonly auditContext: AuditContextService,
    private readonly emitter: EventEmitter2,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  /** Switch the plugin on for the unit, granting at least every required permission at its scope. */
  switchOn(input: SwitchOnInput): Promise<ConsentActResult> {
    return this.commit('SwitchOn', input);
  }

  /** Grant or refuse one optional requested permission of a unit that is switched on. */
  toggle(input: ConsentActInput): Promise<ConsentActResult> {
    return this.commit('Toggle', input);
  }

  /**
   * Answer what the active manifest or a staged update leaves outstanding. A
   * refusal of a required permission switches the unit off in the same act.
   */
  review(input: ConsentActInput): Promise<ConsentActResult> {
    return this.commit('Review', input);
  }

  private async commit(kind: ConsentActKind, input: SwitchOnInput): Promise<ConsentActResult> {
    const initiatedAt = new Date();
    const { unit } = input;
    const household = unit.scopeType === 'Household';
    const scopeType = household ? PluginGrantScope.Household : PluginGrantScope.User;
    const scopeId = household ? unit.householdId : unit.userId;
    const config = household && kind === 'SwitchOn' ? input.config : undefined;
    const sentSecrets = household && kind === 'SwitchOn' ? input.secrets : undefined;

    // The plugin is read once per request, before the transaction (#361). The
    // claim inside it compares the sha this read named with the row it locks,
    // so a manifest that moved since, most often by an activation, is refused
    // stale rather than judged against (#1152).
    const plugin = await loadLivingPlugin(this.db, input.slug);
    const named = this.nameManifest(plugin, input.manifestSha256);

    await this.assertAuthority(unit, input.actorId);

    // A user's switch-on accepts the plugin's user-scope requests. A plugin
    // that makes none has nothing for it to accept, and the unit enablement
    // it would create confers nothing, so it is refused before any lock
    // (#381). Judged on the active manifest, the one a switch-on answers; the
    // claim below pins its sha, so it cannot move before the write.
    if (
      !household &&
      kind === 'SwitchOn' &&
      !named.active.permissionChecks.some((check) => unitOwnsConsentScope(check.consentScope, unit))
    ) {
      throw new PluginConsentActNoUserScopeError(plugin.slug);
    }

    if (household && kind === 'SwitchOn') {
      assertHouseholdSurface(plugin.slug, plugin.scope);
    }

    // Settings, a document or secrets, sent to a plugin whose active manifest
    // has no household part are refused: no household holds settings for it
    // (#581). Checked after the surface, so a plugin with no household
    // switch-on at all is refused as one. A switch-on that sends none passes:
    // there is nothing to judge.
    const householdTarget =
      config === undefined && sentSecrets === undefined
        ? null
        : writableSettingsSchemaTargetOf(named.active.manifest, 'household');

    if (kind === 'SwitchOn') {
      // The rule judges the server's settings for every unit, and reads every
      // household and user unit `unavailable` while the active `server`
      // part's schema cannot be used or rejects them, so every switch-on is
      // refused while either holds, with or without a document (#697).
      // Judged here before any lock, on `Plugin.config` as this read found
      // it, so the common refusal costs no transaction, and judged again on
      // the locked row's document in the claim below. This read can be
      // stale: an activation moves the sha the claim checks and is refused
      // there. A writer to come will change the document without moving it:
      // the uninstall purge #581 adds, then a reinstall of the same artifact.
      // The claim judges the locked row's own document, so it covers that
      // too. A server settings write validates against the active `server`
      // part's schema, so it can only leave a document that conforms. The
      // server's required secrets are judged with it (#581): their names are
      // read here only when the active `server` part requires one, and read
      // again in the claim, where a secret cleared since is seen.
      const { serverSecrets } = await this.secretNamesOf(this.db, plugin.id, named.active, { scopeType: 'Server' });

      assertServerSettingsAdmitSwitchOn(this.configSchema, named.active, plugin.config, serverSecrets);

      // A household part whose schema cannot be used reads every household
      // unit `unavailable` whatever it holds, so it is refused here too,
      // before any lock, after the server's settings as the gate orders them
      // (#1151, #581). Compiling both parts' schemas here leaves the gates
      // inside the transaction nothing to compile while the locks are held.
      const householdSchema = household ? settingsSchemaTargetOf(named.active.manifest, 'household') : null;

      if (householdSchema !== null) {
        this.configSchema.assertUsable(householdSchema);
      }
    }

    // A supplied document is judged against the ACTIVE household part's
    // schema, and supplied secrets against its declarations, before the
    // transaction, so either refusal comes before any lock is taken, in one
    // 422 listing both (#323, #581).
    if (householdTarget !== null) {
      const issues = [
        ...(config === undefined ? [] : this.configSchema.validate({ ...householdTarget, config })),
        ...(sentSecrets === undefined
          ? []
          : this.secretStore.validateChanges(plugin.slug, householdSecretsDeclared(named.active), sentSecrets)),
      ];

      if (issues.length > 0) {
        throw new PluginConfigValidationError(plugin.slug, issues);
      }
    }

    const secretChanges = sentSecretChanges(sentSecrets);
    const correlationId = this.auditContext.getCorrelationId() ?? null;
    const locale = input.locale ?? this.options.defaultLocale;

    const runAct = async (tx: Prisma.TransactionClient): Promise<ActOutcome> => {
      // The household row first, shared (#548): the admin check above took
      // no lock, so a soft-delete can commit in between.
      if (household && !(await lockLiveHousehold(tx, unit.householdId))) {
        throw new PluginUnitHouseholdNotFoundError(unit.householdId);
      }

      // The plugin row next, shared. It must be held before the first grant
      // write: an INSERT into the grants table takes this row through its
      // foreign key only AFTER the grant tuple exists, so without the claim
      // this transaction would take the plugin row last and close a cycle
      // with activation (#398). The claim also compares the sha the consent
      // surface named, so nothing judged below can be judged against a
      // manifest that has since moved (#361, #1150), and returns the staging
      // a staged review answers, which the act records (#1152).
      const { stagingId, secrets } = await this.claimPluginForAct(tx, plugin.id, plugin.slug, {
        source: named.source,
        manifestSha256: input.manifestSha256,
        installedSha256: plugin.installedSha256,
        householdSurface: household && kind === 'SwitchOn',
        serverSettingsManifest: kind === 'SwitchOn' ? named.active : null,
        unit,
      });

      // The catalog and the unit's decisions are read under the claim,
      // through this transaction, so the act judges against the manifest the
      // claim pinned (#361). No lock holds the decisions still: another act
      // on this unit can write between this read and this act's writes, and
      // the later write wins on each permission (#1152). Nothing locks
      // catalog rows: a risk edit landing before the commit leaves the
      // decision's risk below the catalog's, so it confers nothing
      // (`riskCovers`) and fails closed.
      const classification = await this.classifier.classify(plugin.id, unit, named.validated.permissionChecks, {
        source: named.source,
        client: tx,
      });

      // Throws every answer, required-set, ungrantable and risk refusal, so
      // nothing has been written when it does.
      const plan = planConsentAct({
        kind,
        pluginSlug: plugin.slug,
        unit,
        source: named.source,
        checks: named.validated.permissionChecks,
        activeChecks: named.active.permissionChecks,
        classification,
        answers: input.answers,
        locale,
        defaultLocale: this.options.defaultLocale,
      });

      // Read before anything is written, so an act that would change
      // nothing writes nothing: no act, no decision, no event.
      // A retried request then lands exactly where its first attempt left
      // the unit (ADR 0002, docs/adr/0002-retried-writes-use-client-request-ids.md).
      const unitBefore = await this.readUnitEnablement(tx, unit, plugin.id);

      // A document equal to the stored one is no document: the switch-on
      // answers as one that sent none, so it writes no document and
      // announces none (#903).
      const configToWrite =
        unitBefore !== null && config !== undefined && isSameConfigDocument(unitBefore.config, config)
          ? undefined
          : config;

      // A household switch-on asks the dormancy rule, with the active
      // manifest, about the settings it would leave the unit holding: the
      // document it sends, else the retained one, or `{}` for a new unit
      // enablement, with the plugin secrets set for the household. The gate
      // refuses whatever the rule finds dormant. Asked here, before the
      // answer that changes nothing and before any write, so a unit the read
      // would call dormant is refused rather than answered or half-recorded,
      // whether or not it is already switched on (#323, #1151). A sent
      // document passed its schema before the transaction, so only a missing
      // required secret can refuse it here (#581). The server's settings were
      // judged before the transaction and in the claim; the gate is handed
      // them so it asks the rule what the read asks (#697).
      //
      // The household's secrets are judged as this act leaves them: the names
      // the claim read, plus each the act sets, less each it clears (#581).
      // So a switch-on that brings the missing required secret is admitted,
      // and one that clears a required secret is refused before it writes.
      // An accepted window: the household settings PATCH also holds the
      // household row only FOR SHARE, so its clear can commit mid-act. That
      // leaves the state a switch-on and then the clear would leave (#581).
      if (household && kind === 'SwitchOn') {
        assertHeldConfigSatisfiesGate(
          this.configSchema,
          named.active,
          {
            // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a household unit reads from the household table, and TypeScript can't relate readUnitEnablement's result to the household flag (#1321)
            existing: unitBefore as HouseholdPlugin | null,
            secrets: secretNamesAfter(secrets.householdSecrets, secretChanges),
            supplied: configToWrite,
          },
          plugin.config,
          secrets.serverSecrets,
        );
      }

      const standingRows = await tx.pluginGrant.findMany({
        where: {
          pluginId: plugin.id,
          scopeType,
          scopeId,
          permissionSlug: { in: plan.decisions.map((decision) => decision.permissionSlug) },
        },
      });
      const standingBySlug = new Map(standingRows.map((row) => [row.permissionSlug, row]));
      const stand = decisionsStand(plan.decisions, standingBySlug);

      // The household's secrets as the act finds them, read only when it
      // sends some: what its event's before-snapshot names, and whether what
      // it sends changes anything (#581).
      const secretsBefore =
        secretChanges === null
          ? null
          : await this.secretStore.timestamps(tx, {
              declared: householdSecretsDeclared(named.active),
              pluginId: plugin.id,
              unit,
            });
      const secretsChange =
        secretChanges !== null && secretsBefore !== null && changesSecrets(secretChanges, secretsBefore);

      if (kind === 'SwitchOn') {
        // A sent value always writes, so a switch-on that sends one is never
        // the one that changes nothing; a clear of a secret that isn't set
        // is no change (#581).
        if (stand && unitBefore !== null && unitBefore.enabled && configToWrite === undefined && !secretsChange) {
          return { changed: false, unit: unitBefore, switchedOff: false };
        }
      } else {
        // A review that refuses a required permission asks for two things:
        // the denial recorded and the unit off. Both already hold, so it
        // changes nothing and answers as the review that left them so did,
        // `switchedOff` included: this is that review sent again, most
        // often. It is the one review a switched-off unit answers rather
        // than refuses, because the unit is where the request wants it (a
        // state change already at its target answers 2xx, ADR 0002)
        // whichever request put it there.
        if (plan.switchesOff && stand && unitBefore !== null && !unitBefore.enabled) {
          return { changed: false, unit: unitBefore, switchedOff: true };
        }

        // A toggle or review needs the unit switched on, as this read finds
        // it. A switch-off that commits after the read is not waited for:
        // the act's decisions stand on a unit that is off, as any decision
        // does when its unit is switched off later (#1152).
        if (unitBefore === null || !unitBefore.enabled) {
          throw new PluginConsentActUnitOffError(plugin.slug, unit.scopeType);
        }

        // A review that refuses a required permission changes the switch
        // even when its denial already stands (refused while optional, then
        // promoted by an update), so only an act that leaves the unit on can
        // change nothing (#1150).
        if (stand && !plan.switchesOff) {
          return { changed: false, unit: unitBefore, switchedOff: false };
        }
      }

      // A staged review (the claim returned a staging id) writes only the
      // decisions it changes. Activation keeps consent decisions (#1152), so
      // the staged manifest can request again a permission the unit decided
      // under an earlier one; rewritten here, that decision would name this
      // review's act, and rejecting the staging deletes every decision whose
      // act names it, a decision given before the staging existed included.
      // A kept decision the review changes becomes this staging's
      // pre-consent and goes with it, since nothing records the earlier
      // answer to put back. The presentation is unchanged, so the act still
      // records everything shown and answered. An act on the active manifest
      // writes every decision. The plan's decisions are already in permission
      // order, and the filter keeps it.
      const decisions =
        stagingId === null
          ? plan.decisions
          : plan.decisions.filter((decision) => !decisionStands(decision, standingBySlug.get(decision.permissionSlug)));
      const { act, rows } = await writeConsentAct(tx, {
        pluginId: plugin.id,
        pluginSlug: plugin.slug,
        scopeType,
        scopeId,
        kind: PluginConsentActKind[kind],
        manifestVersion: named.version,
        manifestSha256: input.manifestSha256,
        stagingId,
        presentation: plan.presentation,
        decisions,
        standingBySlug,
        actorId: input.actorId,
        decidedAt: initiatedAt,
        correlationId,
      });

      // Every written outcome differs only in the unit it leaves and what
      // happened to it.
      const writtenOutcome = (unitAfter: UnitEnablement, effects: Partial<UnitEffects> = {}): ActOutcome => ({
        changed: true,
        act,
        rows,
        requiredSetRefused: plan.switchesOff,
        unitBefore,
        unit: unitAfter,
        switchedOff: effects.switchedOff ?? false,
        configWritten: effects.configWritten ?? false,
        secretsBefore: effects.secretsBefore ?? null,
      });

      if (kind !== 'SwitchOn') {
        // Switched on: a toggle or review over any other unit was refused above.
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the refusal of an absent unit narrowed unitBefore inside the other branch of the kind check, and the narrowing doesn't reach this one (#1321)
        const switchedOn = unitBefore as UnitEnablement;

        if (!plan.switchesOff) {
          return writtenOutcome(switchedOn);
        }

        const switchedOff = household
          ? await tx.householdPlugin.update({ where: { id: switchedOn.id }, data: { enabled: false } })
          : await tx.userPlugin.update({ where: { id: switchedOn.id }, data: { enabled: false } });

        return writtenOutcome(switchedOff, { switchedOff: true });
      }

      if (household) {
        // A unit already switched on, with no document supplied, needs no
        // write: the gate above has judged the document it holds.
        const written =
          unitBefore !== null && unitBefore.enabled && configToWrite === undefined
            ? unitBefore
            : // By upsert, one statement, whether or not this act read a unit
              // enablement: a first switch-on racing this one can insert the
              // row after this act's read, and the later write then updates
              // it rather than colliding with it (#1152). A new unit
              // enablement holds the supplied document or `{}`;
              // `configToWrite` undefined leaves a retained document as it
              // is, since Prisma writes no column whose value is undefined.
              await tx.householdPlugin.upsert({
                where: { householdId_pluginId: { householdId: unit.householdId, pluginId: plugin.id } },
                create: {
                  householdId: unit.householdId,
                  pluginId: plugin.id,
                  enabled: true,
                  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma's InputJsonValue can't take Record<string, unknown>; the document is JSON the plugin's config schema has checked (#1321)
                  config: (configToWrite ?? {}) as Prisma.InputJsonValue,
                },
                // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma's InputJsonValue can't take Record<string, unknown>; the document is JSON the plugin's config schema has checked (#1321)
                update: { enabled: true, config: configToWrite as Prisma.InputJsonValue | undefined },
              });

        // The household's secrets last, after the unit enablement, as the
        // household settings PATCH writes them after its own (#581).
        if (secretChanges !== null && secretsChange) {
          await this.secretStore.write(tx, { changes: secretChanges, pluginId: plugin.id, unit });
        }

        return writtenOutcome(written, {
          configWritten: configToWrite !== undefined,
          secretsBefore: secretsChange ? secretsBefore : null,
        });
      }

      const written = await tx.userPlugin.upsert({
        where: { userId_pluginId: { userId: unit.userId, pluginId: plugin.id } },
        create: { userId: unit.userId, pluginId: plugin.id, enabled: true },
        update: { enabled: true },
      });

      return writtenOutcome(written);
    };

    // The unit's secret status is read in the act's transaction, so nothing
    // awaited sits between the commit and the act's event: a read that fails
    // rolls the act back whole (#581). The same read gives the event the
    // times after the act's secret writes.
    const { outcome, secretStatus } = await this.db.$transaction(async (tx) => {
      const acted = await runAct(tx);

      return { outcome: acted, secretStatus: await this.unitSecretStatus(tx, plugin.id, named.active, unit) };
    });

    if (!outcome.changed) {
      return {
        act: null,
        changed: false,
        secrets: secretStatus,
        unit: outcome.unit,
        switchedOff: outcome.switchedOff,
      };
    }

    this.emitActEvent(outcome, secretStatus, initiatedAt);

    return {
      act: outcome.act,
      changed: true,
      secrets: secretStatus,
      unit: outcome.unit,
      switchedOff: outcome.switchedOff,
    };
  }

  /**
   * Each plugin secret the active manifest declares for the unit's kind, a
   * household's or a user's, with whether it is set and since when (#581).
   * No query runs where the part declares none.
   */
  private unitSecretStatus(
    tx: Prisma.TransactionClient,
    pluginId: string,
    active: PluginManifestValidationResult,
    unit: ConsentActUnit,
  ): Promise<readonly PluginSecretStatus[]> {
    const part = unit.scopeType === 'Household' ? active.manifest.config.household : active.manifest.config.user;

    return this.secretStore.status(tx, { declared: part?.secrets ?? [], pluginId, unit });
  }

  /**
   * The plugin-row claim of a consent act: the row `FOR SHARE`, as every
   * per-unit writer takes it (#398), and the check that the manifest the act
   * names is still the one the row holds (#1150). The sha pins the exact
   * bytes, so no comparison of the manifest's content is needed.
   *
   * A staged review pins BOTH shas: the staged one it names, and the active
   * one the request read, because the planner judged which staged
   * permissions are new against that active manifest.
   *
   * Returns the staging the act answers: the row's `pending_staging_id`, read
   * under the same lock as the staged sha, for a staged review, and null for
   * an act on the active manifest. A rejection deletes the consent decisions
   * whose act names its staging, so a staged review that named none could
   * never be cleared away (#1152).
   *
   * A switch-on also judges the server's settings on the locked row: its
   * document, and the names of the plugin secrets set for the Server unit,
   * read in this transaction, so a secret cleared since the read before the
   * transaction is seen (#581). The names set for the unit are read in the
   * same query and returned for the household's gate. Nothing is read where
   * the active manifest requires no secret, and nothing for an act that
   * switches no unit on.
   */
  private async claimPluginForAct(
    tx: Prisma.TransactionClient,
    pluginId: string,
    pluginSlug: string,
    expected: {
      /** A household switch-on writes a household surface, which the plugin's scope must still admit. */
      readonly householdSurface: boolean;

      /** `installedSha256` of the plugin row read before the transaction. */
      readonly installedSha256: string;

      readonly manifestSha256: string;

      /**
       * The active manifest a switch-on judges the server's settings against,
       * on the locked row's document (#697); null for an act that switches no
       * unit on.
       */
      readonly serverSettingsManifest: PluginManifestValidationResult | null;

      readonly source: ConsentManifestSource;

      /** The unit the act is for, whose secret names a switch-on reads beside the server's. */
      readonly unit: ConsentActUnit;
    },
  ): Promise<{ readonly secrets: JudgedSecretSets; readonly stagingId: string | null }> {
    const rows = await tx.$queryRaw<ConsentActClaimRow[]>`SELECT uninstalled_at, scope, installed_sha256,
        pending_sha256, pending_staging_id, config
        FROM plugins WHERE id = ${pluginId} FOR SHARE`;
    const row = rows[0];

    if (row === undefined) {
      throw new PluginUnitPluginNotFoundError(pluginSlug);
    }

    if (row.uninstalled_at !== null) {
      throw new PluginUnitPluginTombstonedError(pluginSlug, row.uninstalled_at);
    }

    const current =
      expected.source === 'active'
        ? row.installed_sha256 === expected.manifestSha256
        : row.pending_sha256 === expected.manifestSha256 && row.installed_sha256 === expected.installedSha256;

    if (!current) {
      throw new PluginConsentActStaleError(pluginSlug, 'manifest');
    }

    if (expected.householdSurface) {
      assertHouseholdSurface(pluginSlug, row.scope);
    }

    const secrets =
      expected.serverSettingsManifest === null
        ? NO_SECRET_SETS
        : await this.secretNamesOf(tx, pluginId, expected.serverSettingsManifest, expected.unit);

    if (expected.serverSettingsManifest !== null) {
      assertServerSettingsAdmitSwitchOn(
        this.configSchema,
        expected.serverSettingsManifest,
        row.config,
        secrets.serverSecrets,
      );
    }

    if (expected.source === 'active') {
      return { stagingId: null, secrets };
    }

    // The database keeps the staged columns all set or all null
    // (`plugins_staged_update_all_or_nothing`), so a staged sha with no
    // staging id is unreachable. Should one be read, the review is refused
    // rather than recorded naming no staging.
    if (row.pending_staging_id === null) {
      throw new PluginConsentActStaleError(pluginSlug, 'manifest');
    }

    return { stagingId: row.pending_staging_id, secrets };
  }

  /**
   * The plugin secret names judging `unit` under the active manifest reads
   * (#581): the Server unit's, and a household's own, each only where its
   * part requires a secret, in one query or none.
   */
  private async secretNamesOf(
    db: Pick<Prisma.TransactionClient, 'pluginSecret'>,
    pluginId: string,
    active: PluginManifestValidationResult,
    unit: PluginUnitCoordinates,
  ): Promise<JudgedSecretSets> {
    const names = await loadJudgedSecretNames(db, {
      plugins: [{ id: pluginId, manifest: activeManifestOf(active, this.configSchema) }],
      units: [unit],
    });

    return names.of(unit, pluginId);
  }

  /**
   * The manifest the consent surface named by its sha: the active one, or a
   * staged update's. Any other sha is a consent surface that is out of date.
   * The planner refuses a staged sha for anything but a review.
   */
  private nameManifest(plugin: Plugin, manifestSha256: string): NamedManifest {
    const active = this.revalidate(plugin.slug, plugin.version, plugin.manifestJson);

    if (manifestSha256 === plugin.installedSha256) {
      return { source: 'active', version: plugin.version, validated: active, active };
    }

    if (plugin.pendingSha256 !== null && manifestSha256 === plugin.pendingSha256 && plugin.pendingVersion !== null) {
      const staged = this.revalidate(plugin.slug, plugin.pendingVersion, plugin.pendingManifestJson);

      return { source: 'staged', version: plugin.pendingVersion, validated: staged, active };
    }

    throw new PluginConsentActStaleError(plugin.slug, 'manifest');
  }

  private revalidate(slug: string, version: string, manifestJson: unknown): PluginManifestValidationResult {
    return revalidateStoredManifest(
      { slug, version, manifestJson },
      this.options,
      (pluginSlug, detail, issues) => new PluginUnitManifestError(pluginSlug, detail, issues),
    );
  }

  /**
   * A household act needs a household admin; once the household is deleted,
   * its own admin gets the 404 and anyone else keeps the 403 (#548). A user
   * act is decided by the user themself (#225).
   */
  private async assertAuthority(unit: ConsentActUnit, actorId: string): Promise<void> {
    if (unit.scopeType === 'User') {
      if (actorId !== unit.userId) {
        throw new PluginUnitAuthorityError(actorId);
      }

      return;
    }

    await assertHouseholdAdmin(this.authority, actorId, unit.householdId);
  }

  private readUnitEnablement(
    tx: Prisma.TransactionClient,
    unit: ConsentActUnit,
    pluginId: string,
  ): Promise<UnitEnablement | null> {
    return unit.scopeType === 'Household'
      ? tx.householdPlugin.findUnique({
          where: { householdId_pluginId: { householdId: unit.householdId, pluginId } },
        })
      : tx.userPlugin.findUnique({ where: { userId_pluginId: { userId: unit.userId, pluginId } } });
  }

  /**
   * A recorded act's one lifecycle event (#1153): it names the act and
   * carries what the act did, its consent decisions, switch and configuration
   * write together, so nothing else is announced for them. An act is recorded
   * only when something changes: a switch-on whose decisions stand over a
   * unit already on, with no document supplied or the one it holds (#903),
   * answers `changed: false`, writes nothing and announces nothing.
   */
  private emitActEvent(
    outcome: Extract<ActOutcome, { changed: true }>,
    secretStatus: readonly PluginSecretStatus[],
    initiatedAt: Date,
  ): void {
    const { act, rows, unitBefore, unit } = outcome;
    const secretsWritten =
      outcome.secretsBefore === null
        ? null
        : { before: outcome.secretsBefore, after: secretTimestampsOf(secretStatus) };

    emitConsentActEvent(
      this.emitter,
      {
        change: unitChange(unitBefore, unit, { configWritten: outcome.configWritten, secretsWritten }),
        // A unit already on that the act leaves on was not switched on by it,
        // so a toggle or a switch-on over a running unit gives or refuses
        // consent instead.
        switchedOn: unit.enabled && (unitBefore === null || !unitBefore.enabled),
        outcome: consentActOutcome(act, rows, {
          requiredSetRefused: outcome.requiredSetRefused,
          switchedOff: outcome.switchedOff,
          configWritten: outcome.configWritten,
        }),
      },
      initiatedAt,
    );
  }
}

/**
 * The unit enablement before and after an act, both from the same unit's
 * rows, so the scope the event names and the snapshots it carries agree.
 * When the act wrote a household's configuration, both snapshots carry the
 * document as well: the act's event is the only audit row for that write,
 * and a diff of the switch alone would record nothing of it (#1153). When it
 * changed the household's plugin secrets, both carry their names and times
 * too, never their values (#581).
 */
function unitChange(
  before: UnitEnablement | null,
  after: UnitEnablement,
  effects: { readonly configWritten: boolean; readonly secretsWritten: SecretTimesWritten | null },
): ConsentUnitChange {
  if (isHouseholdEnablement(after)) {
    const { configWritten, secretsWritten } = effects;
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- before is the same unit enablement as after, read before the act, but TypeScript narrows only after (#1321)
    const householdBefore = before as HouseholdPlugin | null;
    const snapshot = (row: HouseholdPlugin, secrets: PluginSecretTimestamps | undefined) => ({
      ...householdSwitchSnapshot(row),
      ...(configWritten ? { config: row.config } : {}),
      ...(secrets === undefined ? {} : { secrets }),
    });

    return {
      scopeType: 'Household',
      before: householdBefore === null ? null : snapshot(householdBefore, secretsWritten?.before),
      after: snapshot(after, secretsWritten?.after),
    };
  }

  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- before is the same unit enablement as after, read before the act, but TypeScript narrows only after (#1321)
  const userBefore = before as UserPlugin | null;

  return {
    scopeType: 'User',
    before: userBefore === null ? null : userSwitchSnapshot(userBefore),
    after: userSwitchSnapshot(after),
  };
}

function isHouseholdEnablement(row: UnitEnablement): row is HouseholdPlugin {
  return 'householdId' in row;
}

/** The plugin secrets the active manifest's household part declares; none without the part (#581). */
function householdSecretsDeclared(active: PluginManifestValidationResult): readonly PluginSecretDeclaration[] {
  return active.manifest.config.household?.secrets ?? [];
}

/**
 * Whether writing `changes` over the secrets set now changes any (#581): a
 * sent value always writes, a fresh time if nothing else; a clear changes
 * only a secret that is set.
 */
function changesSecrets(changes: PluginSecretChanges, setNow: PluginSecretTimestamps): boolean {
  return Object.entries(changes).some(([name, value]) => value !== null || Object.hasOwn(setNow, name));
}
