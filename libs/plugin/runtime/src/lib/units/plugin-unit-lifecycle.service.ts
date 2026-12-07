import type { HouseholdPlugin, Plugin, PluginScope, PluginUnitCoordinates, UserPlugin } from '@bge/database';
import { DatabaseService, lockLiveHousehold, lockUserKeyShare, Prisma } from '@bge/database';
import type { PluginManifestValidationResult } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PluginSettingsUndeclaredError } from '../config/config-schema.errors';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import type { PluginSettingsRead } from '../config/plugin-settings-read';
import { settingsReadOf } from '../config/plugin-settings-read';
import { isSameConfigDocument } from '../config/same-config-document';
import type { SentSettings } from '../config/settings-part';
import { assertSentSettingsValid, declaredSecretsOf, writableSettingsPartOf } from '../config/settings-part';
import { PluginUnitSwitchedOffEvent } from '../events/consent-unit.events';
import { householdSwitchSnapshot, userSwitchSnapshot } from '../events/plugin-event-snapshots';
import type {
  HouseholdPluginConfigSnapshot,
  PluginSecretTimestamps,
  UserPluginConfigSnapshot,
} from '../events/plugin.events';
import { HouseholdPluginConfigUpdatedEvent, UserPluginConfigUpdatedEvent } from '../events/plugin.events';
import { PluginGrantAuthorityService } from '../grants/plugin-grant-authority.service';
import type { ClaimedPluginRow, ManifestSnapshot } from '../manifest/manifest-move';
import { bindManifest, classifyManifestMove } from '../manifest/manifest-move';
import { revalidateStoredManifest } from '../manifest/stored-manifest';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN } from '../plugin-module.options';
import type { PluginSecretChanges, PluginSecretStatus, SecretReadInput } from '../secrets/plugin-secret.service';
import { PluginSecretService } from '../secrets/plugin-secret.service';
import { secretStatusAfterCommit } from '../secrets/secret-status-after-commit';
import { sentSecretChanges } from '../secrets/sent-secrets';
import { assertHouseholdAdmin } from './household-admin-assertion';
import { assertHouseholdSurface, loadLivingPlugin } from './living-plugin';
import type { UnitSettingsPart } from './unit-settings-gate';
import {
  PluginUnitAuthorityError,
  PluginUnitHouseholdNotFoundError,
  PluginUnitManifestError,
  PluginUnitNotEnrolledError,
  PluginUnitPluginChangedError,
  PluginUnitPluginNotFoundError,
  PluginUnitPluginTombstonedError,
} from './unit.errors';

export interface HouseholdUnitActionInput {
  /** The acting household admin — resolved from CLS at the API edge, verified here, never taken from a request body. */
  readonly actorId: string;

  readonly householdId: string;
  readonly slug: string;
}

/**
 * A household settings write (#581): the document, the plugin secrets, or
 * both. A write sends at least one; the API's body validation refuses one
 * with neither.
 */
export interface HouseholdUnitConfigInput extends HouseholdUnitActionInput {
  /** The whole document, replacing the one stored; left out, the document is unchanged. */
  readonly config?: Record<string, unknown>;

  /** By name: a string sets the secret, `null` clears it, and a name left out is unchanged. Validated here. */
  readonly secrets?: Readonly<Record<string, unknown>>;
}

/** A household's settings read (#581): the household and plugin, and the locale its labels are shown in. */
export interface HouseholdSettingsReadInput extends HouseholdUnitActionInput {
  /** The reader's locale; the server's default when left out. */
  readonly locale?: string;
}

/** A household's settings after a write: its unit enablement, and each declared household secret's status. */
export interface HouseholdUnitConfigResult {
  readonly secrets: readonly PluginSecretStatus[];
  readonly unit: HouseholdPlugin;
}

export interface UserUnitActionInput {
  readonly slug: string;

  /**
   * The user whose own unit is addressed. A switch-off takes them as the
   * acting user, as the API edge enforces with the user-actor kind; a
   * settings read or write names the acting user apart, as `actorId`, and
   * refuses any other.
   */
  readonly userId: string;
}

/**
 * A user's own settings write (#228): the document, the plugin secrets, or
 * both, as a household's settings write takes them.
 */
export interface UserUnitConfigInput extends UserUnitActionInput {
  /**
   * The acting user, resolved from CLS at the API edge and verified here to
   * be `userId`: a user's settings are written by that user alone.
   */
  readonly actorId: string;

  /** The whole document, replacing the one stored; left out, the document is unchanged. */
  readonly config?: Record<string, unknown>;

  /** By name: a string sets the secret, `null` clears it, and a name left out is unchanged. Validated here. */
  readonly secrets?: Readonly<Record<string, unknown>>;
}

/** A user's settings read (#228): the user and plugin, the reader, and the locale its labels are shown in. */
export interface UserSettingsReadInput extends UserUnitActionInput {
  /**
   * The reading user, resolved from CLS at the API edge and verified here to
   * be `userId`: a user's settings are read by that user alone, as they are
   * written.
   */
  readonly actorId: string;

  /** The reader's locale; the server's default when left out. */
  readonly locale?: string;
}

/** A user's settings after a write: their unit enablement, and each declared user secret's status (#228). */
export interface UserUnitConfigResult {
  readonly secrets: readonly PluginSecretStatus[];
  readonly unit: UserPlugin;
}

/**
 * A unit enablement after its switch-off, with each plugin secret the active
 * manifest declares for its kind, set or not (#581). `secrets` is null when
 * that read failed after the switch-off committed: the switch-off stands.
 */
export interface UnitSwitchOffResult<Row extends HouseholdPlugin | UserPlugin> {
  readonly secrets: readonly PluginSecretStatus[] | null;
  readonly unit: Row;
}

/**
 * The columns the pre-transaction guards need, and the stored manifest a
 * switch-off's secret status is judged by (#581); the full row is loaded
 * only where the manifest is judged for a write (config).
 */
type LivingPluginRef = Pick<Plugin, 'id' | 'slug' | 'scope' | 'version' | 'manifestJson'>;

/**
 * Per-unit plugin enablement (#323): the household admin's switch-off and
 * settings writes, and the user's own switch-off and settings writes (#228)
 * — `enabled` is the unit's OWN switch and only theirs. Consent standing is
 * not stored on the row: it
 * is derived at read time from the grants (#1149), so no write here reads or
 * sets it.
 *
 * Switching a unit on is a consent act, and lives in
 * `PluginConsentActService` (#1150): it is the only creator of both unit
 * enablements, so every path here addresses a row that already exists and
 * refuses a unit that has none. One hardening rides these writes (from the
 * #322/PR #359 review rounds, recorded on #59):
 *
 * - **The household or user row, then the plugin row**: every transaction here
 *   opens the same way (`openHouseholdUnit` / `openUserUnit`). A household
 *   transaction takes the household row's share lock first (#548), so a
 *   soft-deleted household refuses the write; then the plugin row under
 *   `FOR SHARE`; then the write to the unit enablement itself, which locks
 *   only that row; then the household's plugin secrets a settings write
 *   sends, in name order (#581). A user's transaction opens on the user
 *   row instead, `FOR KEY SHARE`: the lock its secret inserts take through
 *   their foreign key, taken first so an account deletion, which locks the
 *   user row and then cascades, can't hold it while this write holds the
 *   unit enablement. Then the plugin row, its unit enablement, and the
 *   user's plugin secrets in name order (#228). That is the order a
 *   consent act takes them in too, with its consent decisions between the
 *   plugin row and the unit enablement and a switch-on's secrets last, so no
 *   two of these writers can each hold a row the other waits on.
 *   Nothing orders two writers of one unit enablement against each other
 *   (#1152): the later write wins.
 *
 *   The `FOR SHARE` exists because uninstall's purge deletes unit
 *   enablements after claiming the plugin row exclusively: reading the
 *   plugin row shared blocks a concurrent tombstone until this transaction
 *   commits (so the purge sweeps the row it wrote), and a tombstone that
 *   committed first is seen and refused — without it, a write here could
 *   commit against a plugin whose purge had already promised its unit
 *   enablements gone.
 *   It blocks a concurrent ACTIVATION the same way, which is why the
 *   re-read also returns `scope` and `version`: activation rewrites
 *   `version`/`scope`/`manifestJson` together, so every judgment a caller
 *   already made from the pre-transaction manifest is suspect. A household
 *   settings written for a plugin that just became server-scope lands on a
 *   surface the manifest gate says cannot exist; and a caller that DERIVED
 *   something from the manifest — the config schema it validated against —
 *   refuses when the manifest CONTENT moved rather than applying a stale
 *   judgment (#368). A version move is one way that happens, not the test:
 *   an A→B→A activation pair replaces the content and returns the version
 *   to where the caller found it.
 *
 * Switch-off is idempotent: a request that finds the unit already off
 * returns it unchanged — no write, no event. Settings writes are
 * last-writer-wins between callers — no precondition on the DOCUMENT,
 * matching the server settings PATCH — but they do carry the manifest
 * precondition above, because the document was judged against one specific
 * schema. Events are emitted post-commit, one per transition the write
 * found. Two switch-offs sent at once can both find the unit on, so both
 * write and both announce it, and a settings event's `before` can be a
 * document another write has since replaced: the unit ends as a sequence of
 * the same requests would leave it. The overlap is an accepted race
 * (#1432, #1152).
 */
@Injectable()
export class PluginUnitLifecycleService {
  private readonly logger = new Logger(PluginUnitLifecycleService.name);

  /** A household's settings, read and written by its owners and admins (#581). */
  private readonly householdSettings: UnitSettingsKind<
    HouseholdUnitActionInput,
    HouseholdPlugin,
    HouseholdPluginConfigSnapshot
  > = {
    announce: (before, after, initiatedAt) =>
      this.emitter.emit(
        HouseholdPluginConfigUpdatedEvent.eventName,
        new HouseholdPluginConfigUpdatedEvent(before, after, initiatedAt),
      ),
    authorize: async (plugin, { actorId, householdId }) => {
      assertHouseholdSurface(plugin.slug, plugin.scope);
      await assertHouseholdAdmin(this.authority, actorId, householdId);
    },
    coordinates: ({ householdId }) => ({ scopeType: 'Household', householdId }),
    // The household row, the plugin row, the unit enablement when the
    // document changes, then the secrets, in name order: the order a
    // household switch-on takes them, which writes its unit enablement
    // before its secrets, so the two wait on each other rather than
    // deadlock (#581).
    open: (tx, plugin, { householdId }) => this.openHouseholdUnit(tx, plugin, householdId, { expected: plugin }),
    part: 'household',
    read: (pluginId, { householdId }) =>
      this.db.householdPlugin.findUnique({ where: { householdId_pluginId: { householdId, pluginId } } }),
    scopeType: 'Household',
    snapshot: householdConfigSnapshot,
    update: (tx, row, config) => tx.householdPlugin.update({ where: { id: row.id }, data: { config } }),
  };

  /** A user's own settings, read and written by that user alone (#228). */
  private readonly userSettings: UnitSettingsKind<UserSettingsActor, UserPlugin, UserPluginConfigSnapshot> = {
    announce: (before, after, initiatedAt) =>
      this.emitter.emit(
        UserPluginConfigUpdatedEvent.eventName,
        new UserPluginConfigUpdatedEvent(before, after, initiatedAt),
      ),
    authorize: async (_plugin, { actorId, userId }) => {
      if (actorId !== userId) {
        throw new PluginUnitAuthorityError(actorId);
      }
    },
    coordinates: ({ userId }) => ({ scopeType: 'User', userId }),
    // The plugin row, the unit enablement when the document changes, then
    // the secrets, in name order: the order a user's switch-on takes them,
    // which writes its unit enablement before its secrets, so the two wait
    // on each other rather than deadlock (#228). No household row is taken:
    // a user's unit belongs to no household.
    open: (tx, plugin, { userId }) => this.openUserUnit(tx, plugin, userId, { expected: plugin }),
    part: 'user',
    read: (pluginId, { userId }) => this.db.userPlugin.findUnique({ where: { userId_pluginId: { userId, pluginId } } }),
    scopeType: 'User',
    snapshot: userConfigSnapshot,
    update: (tx, row, config) => tx.userPlugin.update({ where: { id: row.id }, data: { config } }),
  };

  constructor(
    private readonly db: DatabaseService,
    private readonly authority: PluginGrantAuthorityService,
    private readonly configSchema: PluginConfigSchemaService,
    private readonly secrets: PluginSecretService,
    private readonly emitter: EventEmitter2,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  /**
   * Disable the plugin for a household. 404 on a never-enabled household —
   * the household's switch-on, a consent act, is the creator of the unit
   * enablement (#1150).
   *
   * The one household operation that does NOT require the household surface
   * to exist. A household unit on a plugin re-scoped to server reads
   * `unavailable` and is still on the household admin's screen (#369, #1151),
   * and switching it off is the one thing they can do with it. The switch is
   * the admin's own intent, so it is all this writes: a re-scope back finds
   * the unit as the admin left it.
   *
   * Answers the household's secret status beside the unit, read after the
   * switch-off committed and announced itself (#581).
   */
  async disableHousehold(input: HouseholdUnitActionInput): Promise<UnitSwitchOffResult<HouseholdPlugin>> {
    const initiatedAt = new Date();
    const plugin = await this.loadLivingRef(input.slug);
    await assertHouseholdAdmin(this.authority, input.actorId, input.householdId);

    const outcome = await this.db.$transaction(async (tx) => {
      const existing = await this.openHouseholdUnit(tx, plugin, input.householdId, { requireSurface: false });

      if (existing === null) {
        throw new PluginUnitNotEnrolledError(plugin.slug, 'Household');
      }

      if (!existing.enabled) {
        return { before: null, row: existing };
      }

      const row = await tx.householdPlugin.update({ where: { id: existing.id }, data: { enabled: false } });

      return { before: existing, row };
    });

    if (outcome.before !== null) {
      this.emitter.emit(
        PluginUnitSwitchedOffEvent.eventName,
        new PluginUnitSwitchedOffEvent(
          {
            scopeType: 'Household',
            before: householdSwitchSnapshot(outcome.before),
            after: householdSwitchSnapshot(outcome.row),
          },
          initiatedAt,
        ),
      );
    }

    const secrets = await this.unitSecretStatusAfterCommit(plugin, 'household', {
      scopeType: 'Household',
      householdId: input.householdId,
    });

    return { unit: outcome.row, secrets };
  }

  /**
   * Replace a household's plugin settings: its document, its plugin secrets,
   * or both, in one transaction (#581). Validates against the ACTIVE
   * manifest's `config.household` part and writes the settings and nothing
   * else: a household unit's dormancy is worked out when read from the
   * settings it holds, so the next read reports the state that follows from
   * this one (#1151). A manifest with no household part has no household
   * settings, document or secrets, and the write is refused (#581). 404 on a
   * never-enabled household. Answers the unit enablement and each declared
   * household secret's status.
   */
  async updateHouseholdConfig(input: HouseholdUnitConfigInput): Promise<HouseholdUnitConfigResult> {
    return this.writeSettings(this.householdSettings, input);
  }

  /**
   * A household's plugin settings as they stand, with what a form needs to
   * show them: the household part's schema and `required`, the unit's
   * document, and each declared household secret's label, in `locale`, and
   * status, never a value (#581). A household admin never receives the
   * plugin manifest, so the read carries them. Asks what the
   * write asks, in its order: a plugin that is installed, a household surface,
   * an owner or admin of the household, and a manifest with a household part,
   * since a plugin without one has no household settings to show.
   *
   * A household with no unit enablement reads an empty document and every
   * secret unset: nothing is stored, and the unit's switch-on, which creates
   * it, is not this read's business. A unit that is switched off reads what it
   * kept. Takes no lock: it writes nothing, and a write landing between its two
   * reads is seen whole or not at all, as for any two reads.
   */
  async readHouseholdSettings(input: HouseholdSettingsReadInput): Promise<PluginSettingsRead> {
    return this.readSettings(this.householdSettings, input);
  }

  /**
   * Replace a user's own plugin settings: their document, their plugin
   * secrets, or both, in one transaction (#228), as a household's settings
   * write does for the household. Written by that user alone. Validates
   * against the ACTIVE manifest's `config.user` part, which a plugin of any
   * scope may declare, since a user's unit is a surface at every plugin scope
   * (#225). A manifest with no user part has no user settings, and the write
   * is refused. 404 on a user who never switched the plugin on: the
   * switch-on, a consent act, creates the unit enablement (#1150). Answers the
   * unit enablement and each declared user secret's status.
   */
  async updateUserConfig(input: UserUnitConfigInput): Promise<UserUnitConfigResult> {
    return this.writeSettings(this.userSettings, input);
  }

  /**
   * A user's own plugin settings as they stand, with what a form needs to
   * show them, as a household's settings read answers them (#228): the user
   * part's schema and `required`, the user's document, and each declared user
   * secret's label, in `locale`, and status, never a value. Read by that user
   * alone, as the write is. A plugin whose manifest has no user part has no
   * user settings to show. A user with no unit enablement reads an empty
   * document and every secret unset. Takes no lock: it writes nothing.
   */
  async readUserSettings(input: UserSettingsReadInput): Promise<PluginSettingsRead> {
    return this.readSettings(this.userSettings, input);
  }

  /**
   * Switch off the user's own unit. 404 without a unit enablement — the
   * user's switch-on, a consent act, is its only creator (#1150). Found
   * off: no write, no event. Answers the user's secret status beside the
   * unit, read after the switch-off committed and announced itself (#581).
   */
  async disableUser(input: UserUnitActionInput): Promise<UnitSwitchOffResult<UserPlugin>> {
    const initiatedAt = new Date();
    const plugin = await this.loadLivingRef(input.slug);

    const outcome = await this.db.$transaction(async (tx) => {
      const existing = await this.openUserUnit(tx, plugin, input.userId);

      if (existing === null) {
        throw new PluginUnitNotEnrolledError(plugin.slug, 'User');
      }

      if (!existing.enabled) {
        return { before: null, row: existing };
      }

      const row = await tx.userPlugin.update({ where: { id: existing.id }, data: { enabled: false } });

      return { before: existing, row };
    });

    if (outcome.before !== null) {
      this.emitter.emit(
        PluginUnitSwitchedOffEvent.eventName,
        new PluginUnitSwitchedOffEvent(
          {
            scopeType: 'User',
            before: userSwitchSnapshot(outcome.before),
            after: userSwitchSnapshot(outcome.row),
          },
          initiatedAt,
        ),
      );
    }

    const secrets = await this.unitSecretStatusAfterCommit(plugin, 'user', {
      scopeType: 'User',
      userId: input.userId,
    });

    return { unit: outcome.row, secrets };
  }

  /**
   * Every unit-state transaction opens the same way, fused into one helper
   * so obtaining the row WITHOUT the plugin row's share lock has no
   * convenient API: the household row's liveness under `FOR SHARE` (#548),
   * then the plugin row's, then a plain read of the unit enablement, which the
   * caller's write then locks. See the class doc for why the plugin row's
   * share lock is load-bearing against uninstall's purge.
   *
   * The scope re-check runs on the freshly read row and reuses the same
   * predicate the pre-transaction guard used, so an activation that
   * re-scoped the plugin mid-request cannot leave household settings behind.
   *
   * `expected` is supplied by the caller that already DERIVED something
   * from the pre-transaction manifest — the config schema — and refuses the
   * write if the manifest moved underneath it. The move is detected by
   * comparing the manifest CONTENT under the lock (#368); `version` and
   * `installedAt` ride along to say WHICH writer moved it, since the two
   * differ in whether the client's consent starts again from zero. The paths
   * that read no manifest (the switch-offs) pass nothing: a manifest move
   * changes nothing about flipping a switch, and refusing one would be a
   * failure invented for no reader's benefit.
   *
   * `requireSurface: false` exists for disable, its only caller. A household
   * unit enablement whose plugin has been re-scoped to server still exists
   * and reads `unavailable` (#369, #1151), on the household's screen with
   * that state, so refusing the one operation that can act on it would leave
   * an admin looking at a unit with no lever at all. The settings PATCH keeps
   * refusing: it would have to write a surface the scope rule says cannot
   * exist, while disable only records an intent about a unit enablement that
   * already does.
   */
  private async openHouseholdUnit(
    tx: Prisma.TransactionClient,
    plugin: LivingPluginRef,
    householdId: string,
    options: { readonly expected?: ManifestSnapshot; readonly requireSurface?: boolean } = {},
  ): Promise<HouseholdPlugin | null> {
    // The household row, shared, before anything else (#548). The admin check
    // ran before the transaction and took no lock, so a soft-delete can commit
    // in between: this waits out one in flight and refuses one that committed.
    // First because a soft-delete holds the row while it runs and touches no
    // plugin table, so a unit write can queue behind it but never close a cycle
    // with it.
    if (!(await lockLiveHousehold(tx, householdId))) {
      throw new PluginUnitHouseholdNotFoundError(householdId);
    }

    const { scope } = await this.assertStillLiving(tx, plugin, options.expected);

    if (options.requireSurface !== false) {
      assertHouseholdSurface(plugin.slug, scope);
    }

    return tx.householdPlugin.findUnique({
      where: { householdId_pluginId: { householdId, pluginId: plugin.id } },
    });
  }

  /**
   * The user-scope twin of {@link openHouseholdUnit}: the user row's key
   * share lock, the plugin row's share lock, then a plain read of the unit
   * enablement. The user row comes first, as the household row does for a
   * household, so an account deletion that commits mid-write waits or is
   * waited on rather than deadlocking with a secret insert (#228). No scope
   * assertion: `UserPlugin` is a real surface at every plugin scope (#225),
   * so there is no re-scoping that invalidates a user's unit. `expected` is
   * the settings write's, as for a household (#228).
   */
  private async openUserUnit(
    tx: Prisma.TransactionClient,
    plugin: LivingPluginRef,
    userId: string,
    options: { readonly expected?: ManifestSnapshot } = {},
  ): Promise<UserPlugin | null> {
    await lockUserKeyShare(tx, userId);
    await this.assertStillLiving(tx, plugin, options.expected);

    return tx.userPlugin.findUnique({
      where: { userId_pluginId: { userId, pluginId: plugin.id } },
    });
  }

  /**
   * The in-transaction half of the tombstone guard: the pre-transaction
   * read raced anything that committed between it and this transaction.
   * `FOR SHARE` (not `FOR UPDATE`) so concurrent unit writes for the same
   * plugin do not serialize against each other — only against a writer of
   * the plugin row itself, which is exactly the uninstall and the
   * activation this exists to order against. Returns the row's CURRENT
   * scope and version so the caller can re-run its gates against them
   * rather than against the pre-transaction snapshot. Raw SQL because
   * Prisma exposes no row-lock API; the unqualified table name resolves via
   * the per-worker `search_path`.
   *
   * The manifest comparison rides this same statement rather than a second
   * read: it must observe the row this lock froze, and a follow-up SELECT
   * would be a second observation of a value that had already stopped
   * moving — one more round trip for no additional truth.
   */
  private async assertStillLiving(
    tx: Prisma.TransactionClient,
    plugin: LivingPluginRef,
    expected?: ManifestSnapshot,
  ): Promise<{ scope: PluginScope; version: string }> {
    // Bound as text and cast, so the comparison is `jsonb = jsonb` and runs on
    // the same read that takes the lock (see bindManifest for the round-trip
    // caveat). NULL for the callers that pass no snapshot — the comparison
    // then yields NULL, which the guard never consults.
    const expectedManifest = expected === undefined ? null : bindManifest(expected.manifestJson);
    const rows = await tx.$queryRaw<
      (ClaimedPluginRow & { scope: PluginScope })[]
    >`SELECT uninstalled_at, scope, version, installed_at, manifest_json = ${expectedManifest}::jsonb AS manifest_matches
        FROM plugins WHERE id = ${plugin.id} FOR SHARE`;
    const row = rows[0];

    if (row === undefined) {
      throw new PluginUnitPluginNotFoundError(plugin.slug);
    }

    if (row.uninstalled_at !== null) {
      throw new PluginUnitPluginTombstonedError(plugin.slug, row.uninstalled_at);
    }

    if (expected !== undefined) {
      const kind = classifyManifestMove(row, expected);

      if (kind !== null) {
        throw new PluginUnitPluginChangedError(plugin.slug, kind, expected.version, row.version);
      }
    }

    return { scope: row.scope, version: row.version };
  }

  /**
   * The narrow variant of `loadLivingPlugin`, for paths that only need the
   * plugin's identity (disable, the user's switch-off). The stored manifest
   * is fetched, because the switch-off answers with its unit's secret status
   * and that lists the names the manifest declares (#581); the pending
   * manifest is not, so a switch never carries a staged update's tens of KB
   * of JSON.
   */
  private async loadLivingRef(slug: string): Promise<LivingPluginRef> {
    const plugin = await this.db.plugin.findUnique({
      where: { slug },
      select: { id: true, slug: true, scope: true, version: true, manifestJson: true, uninstalledAt: true },
    });

    if (plugin === null) {
      throw new PluginUnitPluginNotFoundError(slug);
    }

    if (plugin.uninstalledAt !== null) {
      throw new PluginUnitPluginTombstonedError(plugin.slug, plugin.uninstalledAt);
    }

    return {
      id: plugin.id,
      slug: plugin.slug,
      scope: plugin.scope,
      version: plugin.version,
      manifestJson: plugin.manifestJson,
    };
  }

  /**
   * Each plugin secret the active manifest declares for a unit of `part`'s
   * kind, with whether it is set and since when (#581). Read after the write
   * it follows has committed, so a failed read, a manifest that no longer
   * re-validates included, answers null and is logged. No query runs where
   * the part declares none.
   */
  private unitSecretStatusAfterCommit(
    plugin: LivingPluginRef,
    part: 'household' | 'user',
    unit: PluginUnitCoordinates,
  ): Promise<readonly PluginSecretStatus[] | null> {
    return secretStatusAfterCommit(this.logger, plugin.slug, () =>
      this.secrets.status(this.db, {
        declared: declaredSecretsOf(this.revalidate(plugin).manifest, part),
        pluginId: plugin.id,
        unit,
      }),
    );
  }

  /**
   * A household's or a user's settings write (#581, #228): the plugin found
   * and the actor authorized, the sent settings judged before the
   * transaction, then, once the transaction has opened on the unit
   * enablement, the document when it changed, then the secrets, the order a
   * switch-on writes them in. A unit with no unit enablement is refused: its
   * switch-on creates it (#1150).
   *
   * The document it holds, sent again, is no change, and neither is a clear
   * of a secret that isn't set; a sent value always writes (#903). A write
   * that changes nothing announces nothing; otherwise the snapshots before
   * and after come from the same transaction as the write, and one read after
   * it answers the response's status too.
   */
  private async writeSettings<
    Who extends { readonly slug: string },
    Row extends { readonly config: Prisma.JsonValue },
    Snapshot,
  >(
    kind: UnitSettingsKind<Who, Row, Snapshot>,
    input: SentSettings & Who,
  ): Promise<{ readonly secrets: readonly PluginSecretStatus[]; readonly unit: Row }> {
    const initiatedAt = new Date();
    const plugin = await loadLivingPlugin(this.db, input.slug);
    await kind.authorize(plugin, input);

    const { secretRead, secretChanges } = this.judgeSettingsWrite(plugin, kind.part, kind.coordinates(input), input);

    const outcome = await this.db.$transaction(async (tx): Promise<UnitSettingsWritten<Row, Snapshot>> => {
      const existing = await kind.open(tx, plugin, input);

      if (existing === null) {
        throw new PluginUnitNotEnrolledError(plugin.slug, kind.scopeType);
      }

      const { config } = input;
      const documentChanged = config !== undefined && !isSameConfigDocument(existing.config, config);
      const row = documentChanged
        ? // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma's InputJsonValue can't take Record<string, unknown>; the document is JSON the plugin's config schema has checked (#1321)
          await kind.update(tx, existing, config as Prisma.InputJsonValue)
        : existing;
      const secretChange = await this.secrets.applyChanges(tx, { ...secretRead, changes: secretChanges });

      if (!documentChanged && secretChange.changedNames.length === 0) {
        return { changed: false, row: existing, status: secretChange.status };
      }

      return {
        changed: true,
        before: kind.snapshot(existing, secretChange.before),
        after: kind.snapshot(row, secretChange.after),
        row,
        status: secretChange.status,
      };
    });

    if (outcome.changed) {
      kind.announce(outcome.before, outcome.after, initiatedAt);
    }

    return { unit: outcome.row, secrets: outcome.status };
  }

  /**
   * A household's or a user's settings read (#581, #228), asking what the
   * write asks, in its order: a plugin that is installed, an actor the kind
   * admits, and a manifest with the kind's part, since a plugin without one
   * has no settings of that kind to show.
   */
  private async readSettings<
    Who extends { readonly slug: string },
    Row extends { readonly config: Prisma.JsonValue },
    Snapshot,
  >(
    kind: UnitSettingsKind<Who, Row, Snapshot>,
    input: Who & { readonly locale?: string },
  ): Promise<PluginSettingsRead> {
    const plugin = await loadLivingPlugin(this.db, input.slug);
    await kind.authorize(plugin, input);

    const part = this.revalidate(plugin).manifest.config[kind.part];

    if (part === undefined) {
      throw new PluginSettingsUndeclaredError(plugin.slug, kind.part);
    }

    const row = await kind.read(plugin.id, input);
    const status = await this.secrets.status(this.db, {
      declared: part.secrets,
      pluginId: plugin.id,
      unit: kind.coordinates(input),
    });

    return settingsReadOf(part, row?.config, status, {
      locale: input.locale ?? this.options.defaultLocale,
      defaultLocale: this.options.defaultLocale,
    });
  }

  /**
   * Judges a household's or a user's settings write before its transaction
   * (#581, #228): the ACTIVE manifest's part for the unit must exist, and the
   * sent settings must pass it (`assertSentSettingsValid`). Answers the unit's
   * secret declarations and the changes the write sends.
   */
  private judgeSettingsWrite(
    plugin: Plugin,
    part: UnitSettingsPart,
    unit: PluginUnitCoordinates,
    sent: SentSettings,
  ): { readonly secretChanges: PluginSecretChanges | null; readonly secretRead: SecretReadInput } {
    const settingsPart = writableSettingsPartOf(this.revalidate(plugin).manifest, part);

    assertSentSettingsValid(this.configSchema, this.secrets, settingsPart, sent);

    const secretRead = { declared: settingsPart.declared, pluginId: plugin.id, unit };

    return { secretRead, secretChanges: sentSecretChanges(sent.secrets) };
  }

  private revalidate(plugin: Pick<Plugin, 'slug' | 'version' | 'manifestJson'>): PluginManifestValidationResult {
    return revalidateStoredManifest(
      plugin,
      this.options,
      (pluginSlug, detail, issues) => new PluginUnitManifestError(pluginSlug, detail, issues),
    );
  }
}

/** Who reads or writes a user's own settings: the acting user and the user whose unit it is, who must agree (#228). */
type UserSettingsActor = Pick<UserUnitConfigInput, 'actorId' | 'slug' | 'userId'>;

/**
 * What tells a household's settings from a user's (#581, #228): the part
 * they are judged by, who may read and write them, the unit enablement and
 * how a write's transaction opens on it, and the event a change announces.
 * The settings write and read are one frame each over it.
 */
interface UnitSettingsKind<Who, Row extends { readonly config: Prisma.JsonValue }, Snapshot> {
  /** Announces a write that changed something, after it committed. */
  announce(before: Snapshot, after: Snapshot, initiatedAt: Date): void;

  /** Refuses an actor who may not read or write the unit's settings, before anything is judged. */
  authorize(plugin: Plugin, who: Who): Promise<void>;

  coordinates(who: Who): PluginUnitCoordinates;

  /** Opens a write's transaction on the unit enablement, in the lock order the kind's switch-on takes; `null` when it has none. */
  open(tx: Prisma.TransactionClient, plugin: Plugin, who: Who): Promise<Row | null>;

  readonly part: UnitSettingsPart;

  /** The unit enablement as it stands, read with no lock; `null` when it has none. */
  read(pluginId: string, who: Who): Promise<Row | null>;

  /** Names the kind in the refusal of a unit with no unit enablement. */
  readonly scopeType: 'Household' | 'User';

  snapshot(row: Row, secrets: PluginSecretTimestamps): Snapshot;
  update(tx: Prisma.TransactionClient, row: Row, config: Prisma.InputJsonValue): Promise<Row>;
}

/**
 * What a household's or a user's settings write left (#581, #228): the unit
 * enablement and its secrets' status, and, when it changed anything, the
 * snapshots its event carries.
 */
type UnitSettingsWritten<Row, Snapshot> =
  | { readonly changed: false; readonly row: Row; readonly status: readonly PluginSecretStatus[] }
  | {
      readonly after: Snapshot;
      readonly before: Snapshot;
      readonly changed: true;
      readonly row: Row;
      readonly status: readonly PluginSecretStatus[];
    };

/**
 * A household's settings as their event carries them, built field by field
 * so a column the row gains never rides the event unannounced: the switch and
 * the row's times are not what the event is about (#581).
 */
function householdConfigSnapshot(row: HouseholdPlugin, secrets: PluginSecretTimestamps): HouseholdPluginConfigSnapshot {
  const { id, householdId, pluginId, config } = row;

  return { id, householdId, pluginId, config, secrets };
}

/** A user's settings as their event carries them, built field by field as a household's are (#228). */
function userConfigSnapshot(row: UserPlugin, secrets: PluginSecretTimestamps): UserPluginConfigSnapshot {
  const { id, userId, pluginId, config } = row;

  return { id, userId, pluginId, config, secrets };
}
