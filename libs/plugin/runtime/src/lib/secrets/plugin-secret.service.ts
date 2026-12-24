import type { DatabaseService, PluginScopeCoordinates, PluginUnitCoordinates } from '@bge/database';
import { Prisma, scopeCoordinatesOfUnit } from '@bge/database';
import { EncryptionService } from '@bge/services';
import type { PluginSecretDeclaration } from '@boardgamesempire/plugin-manifest';
import { PLUGIN_SECRET_MAX_LENGTH } from '@boardgamesempire/plugin-manifest';
import { Injectable } from '@nestjs/common';
import type { PluginConfigIssue } from '../config/config-schema.errors';
import { limitedIssues } from '../config/settings-issue-limit';
import type { PluginSecretTimestamps } from '../events/plugin.events';
import type { PluginSecretIssueKeyword } from './plugin-secret.errors';
import { pluginSecretIssue } from './plugin-secret.errors';
import type { UndecryptableSecret } from './undecryptable-secret-log';

/** One declared secret as a response lists it: whether it is set, and since when. Never a value. */
export interface PluginSecretStatus {
  readonly name: string;
  readonly set: boolean;
  readonly updatedAt: Date | null;
}

/** What `reveal` answers: the values it decrypted, and the set secrets it could not. */
export interface PluginSecretReveal {
  readonly undecryptable: readonly UndecryptableSecret[];
  readonly values: Readonly<Record<string, string>>;
}

/**
 * The plugin secrets a settings write sends, once `validateChanges` has
 * passed them (#581): a string sets a secret, `null` clears one the part
 * does not require, and a name left out is unchanged.
 */
export type PluginSecretChanges = Readonly<Record<string, string | null>>;

/**
 * What one unit's secret change did, read inside the writer's transaction
 * (#581): the names it changed, the set secrets' times before and after it,
 * and each declared secret's status after it. The after times are derived
 * from that status, so the response and the event agree from one read.
 */
export interface PluginSecretChangeResult {
  readonly after: PluginSecretTimestamps;
  readonly before: PluginSecretTimestamps;

  /** Empty when the change wrote nothing: no changes were sent, or only clears of secrets that are not set. */
  readonly changedNames: readonly string[];

  readonly status: readonly PluginSecretStatus[];
}

/** A database handle a secret read runs on: the service itself, or the transaction a writer holds. */
type SecretReader = DatabaseService | Prisma.TransactionClient;

/** What a read names: the plugin, its consent unit, and the secrets the active manifest declares there. */
export interface SecretReadInput {
  readonly declared: readonly PluginSecretDeclaration[];
  readonly pluginId: string;
  readonly unit: PluginUnitCoordinates;
}

/** One unit's secret change: what a read names, the validated changes, and the times before when already read. */
export interface SecretChangeInput extends SecretReadInput {
  /**
   * The set secrets' times as the caller's transaction already read them,
   * for a caller that had to judge the change before writing it (a
   * household's or a user's switch-on). Read here when left out.
   */
  readonly before?: PluginSecretTimestamps;

  /** Null when the write sends no secret: nothing is written, and the before and after times are the same read. */
  readonly changes: PluginSecretChanges | null;
}

/**
 * The plugin secret store (#581): the only reader and writer of
 * `PluginSecret.ciphertext`. Values are encrypted with `EncryptionService`
 * on the way in and decrypted only by {@link reveal}, to hand to plugin code.
 * Every other read answers with names and times. An external secret store
 * replaces this service, not its callers (#1669).
 *
 * Reads list only the names the caller says the active manifest declares. A
 * secret it no longer declares stays in the table, withheld: not listed, not
 * counted and not revealed until a manifest declares it again, or an
 * uninstall deletes it.
 *
 * Writes run inside the caller's transaction, after the locks that
 * transaction already takes for the settings document (the lock order is the
 * code path's own), so a document and its secrets change together or not at
 * all. This service takes no lock of its own.
 */
@Injectable()
export class PluginSecretService {
  constructor(private readonly encryption: EncryptionService) {}

  /**
   * The issues with a sent secrets map, collected rather than thrown, so the
   * caller can refuse them with the settings document's in one 422. Pure.
   *
   * A string sets a secret, `null` clears it, and a name left out is
   * unchanged. A name the part doesn't declare is refused, a clear included:
   * a withheld secret is not the caller's to touch. A secret the part
   * declares `required` can be replaced but not cleared, as a schema's
   * required property can't be left out of the document that replaces it: a
   * write never takes away what the unit needs to be served. A value is a
   * non-empty string of at most `PLUGIN_SECRET_MAX_LENGTH` characters.
   * Messages name the secret, never the value. At most `SETTINGS_ISSUES_MAX`
   * are listed, then an issue that says there are more.
   */
  validateChanges(
    slug: string,
    declared: readonly PluginSecretDeclaration[],
    changes: Readonly<Record<string, unknown>>,
  ): readonly PluginConfigIssue[] {
    const declarations = new Map(declared.map((secret) => [secret.name, secret]));
    const refused: { readonly keyword: PluginSecretIssueKeyword; readonly name: string }[] = [];

    for (const [name, value] of Object.entries(changes)) {
      const declaration = declarations.get(name);
      const keyword = declaration === undefined ? 'secret-undeclared' : valueIssueOf(value, declaration.required);
      if (keyword !== null) {
        refused.push({ keyword, name });
      }
    }

    return limitedIssues(refused, ({ keyword, name }) => pluginSecretIssue(slug, name, keyword));
  }

  /**
   * One unit's secret change, in the caller's transaction, after the locks
   * that transaction takes for the settings document (#581). Every settings
   * writer runs it: the server, household and user settings PATCHes and the
   * household and user switch-ons (#228). It reads the set secrets' times
   * before the change (unless the caller already did), writes the changes,
   * and reads the status after, so the writer's response and its event's
   * snapshots come from the same transaction as the write.
   */
  async applyChanges(tx: Prisma.TransactionClient, input: SecretChangeInput): Promise<PluginSecretChangeResult> {
    if (input.changes === null) {
      const status = await this.status(tx, input);
      const times = secretTimestampsOf(status);

      return { after: times, before: input.before ?? times, changedNames: [], status };
    }

    const before = input.before ?? (await this.timestamps(tx, input));
    const changedNames = await this.write(tx, { changes: input.changes, pluginId: input.pluginId, unit: input.unit });
    const status = await this.status(tx, input);

    return { after: secretTimestampsOf(status), before, changedNames, status };
  }

  /**
   * Applies validated changes for one unit, in the caller's transaction, and
   * answers the names it changed, by the rule `changedSecretNames` states,
   * judged at the rows: a clear counts only when it deletes one.
   *
   * Names are applied in sorted order, so two writers of one unit touch its
   * rows in the same order.
   */
  async write(
    tx: Prisma.TransactionClient,
    input: {
      readonly changes: PluginSecretChanges;
      readonly pluginId: string;
      readonly unit: PluginUnitCoordinates;
    },
  ): Promise<readonly string[]> {
    const { scopeType, scopeId } = scopeCoordinatesOfUnit(input.unit);
    const changed: string[] = [];

    for (const name of Object.keys(input.changes).sort()) {
      const value: unknown = input.changes[name];
      // Checked before `encrypt`, whose own TypeError would print the value.
      // `validateChanges` refuses these first; reaching here is a caller bug.
      assertSecretValueSent(name, value);

      if (value === null) {
        const { count } = await tx.pluginSecret.deleteMany({
          where: { pluginId: input.pluginId, scopeType, scopeId, name },
        });
        if (count > 0) {
          changed.push(name);
        }

        continue;
      }

      await this.upsert(tx, input, { scopeType, scopeId }, name, this.encryption.encrypt(value));
      changed.push(name);
    }

    return changed;
  }

  /** Each declared secret, in declaration order, with whether it is set and since when. */
  async status(db: SecretReader, input: SecretReadInput): Promise<readonly PluginSecretStatus[]> {
    const times = await this.setTimes(db, input);

    return input.declared.map(({ name }) => {
      const updatedAt = times.get(name) ?? null;

      return { name, set: updatedAt !== null, updatedAt };
    });
  }

  /**
   * Each set declared secret's name and ISO `updatedAt`, for the settings
   * events: a rotation shows as a changed time, and no value is carried.
   */
  async timestamps(db: SecretReader, input: SecretReadInput): Promise<PluginSecretTimestamps> {
    return secretTimestampsOf(await this.status(db, input));
  }

  /**
   * The decrypted value of each set declared secret, for handing to plugin
   * code and nowhere else, as a frozen record.
   *
   * A secret that no longer decrypts (the server's `DATA_ENCRYPTION_KEY`
   * changed, say) is left out of `values` and named in `undecryptable`, with
   * the time it was set: never thrown into plugin code, and never carried
   * with its value or ciphertext. The caller logs it: callers reveal on every
   * reload and plugin call, so only they can log it once
   * (`createUndecryptableSecretLog`), and this service holds no state. For
   * the same reason it decrypts with `tryDecrypt`, which logs nothing, where
   * `decrypt` would log each failure on every reveal.
   */
  async reveal(db: SecretReader, input: SecretReadInput): Promise<PluginSecretReveal> {
    const declaredNames = input.declared.map((secret) => secret.name);
    if (declaredNames.length === 0) {
      return { values: Object.freeze({}), undecryptable: [] };
    }

    const { scopeType, scopeId } = scopeCoordinatesOfUnit(input.unit);
    const rows = await db.pluginSecret.findMany({
      where: { pluginId: input.pluginId, scopeType, scopeId, name: { in: declaredNames } },
      select: { name: true, ciphertext: true, updatedAt: true },
    });

    const values: Record<string, string> = {};
    const undecryptable: UndecryptableSecret[] = [];
    for (const row of rows) {
      const value = this.encryption.tryDecrypt(row.ciphertext);
      if (value === undefined) {
        undecryptable.push({ name: row.name, updatedAt: row.updatedAt });
        continue;
      }

      values[row.name] = value;
    }

    return { values: Object.freeze(values), undecryptable };
  }

  /** Deletes every secret of the plugin, in every unit, in the caller's transaction: every uninstall does. */
  async deleteAllFor(tx: Prisma.TransactionClient, pluginId: string): Promise<void> {
    await tx.pluginSecret.deleteMany({ where: { pluginId } });
  }

  /**
   * Sets one secret's ciphertext. Prisma runs this as one native
   * `INSERT … ON CONFLICT … DO UPDATE` only while the where is exactly the
   * create's key, nothing is nested and the select is scalar; break any of
   * those and it falls back to a read then a create, and two first writes of
   * one name race into a unique violation (P2002).
   *
   * A malformed argument makes Prisma throw a validation error that prints
   * every argument, the ciphertext among them, so that error is replaced by
   * one that names only the plugin and the secret, with no cause attached.
   */
  private async upsert(
    tx: Prisma.TransactionClient,
    input: { readonly pluginId: string; readonly unit: PluginUnitCoordinates },
    { scopeType, scopeId }: PluginScopeCoordinates,
    name: string,
    ciphertext: string,
  ): Promise<void> {
    try {
      await tx.pluginSecret.upsert({
        where: { pluginId_scopeType_scopeId_name: { pluginId: input.pluginId, scopeType, scopeId, name } },
        create: {
          pluginId: input.pluginId,
          scopeType,
          scopeId,
          householdId: input.unit.scopeType === 'Household' ? input.unit.householdId : null,
          userId: input.unit.scopeType === 'User' ? input.unit.userId : null,
          name,
          ciphertext,
        },
        update: { ciphertext },
        select: { name: true },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientValidationError) {
        // eslint-disable-next-line preserve-caught-error -- Prisma's validation error prints every argument, the ciphertext among them, so it must not ride along as the cause (#581)
        throw new Error(
          `Plugin secret '${name}' of plugin '${String(input.pluginId)}' could not be written: Prisma refused the write's arguments`,
        );
      }

      throw error;
    }
  }

  /** Name → `updatedAt` of the unit's set secrets among the declared names, reading no ciphertext. */
  private async setTimes(db: SecretReader, input: SecretReadInput): Promise<ReadonlyMap<string, Date>> {
    const declaredNames = input.declared.map((secret) => secret.name);
    if (declaredNames.length === 0) {
      return new Map();
    }

    const { scopeType, scopeId } = scopeCoordinatesOfUnit(input.unit);
    const rows = await db.pluginSecret.findMany({
      where: { pluginId: input.pluginId, scopeType, scopeId, name: { in: declaredNames } },
      select: { name: true, updatedAt: true },
    });

    return new Map(rows.map((row) => [row.name, row.updatedAt]));
  }
}

/**
 * The secrets a status names as set, each with its ISO `updatedAt`, in
 * declaration order: the shape a settings event carries (#581).
 */
export function secretTimestampsOf(status: readonly PluginSecretStatus[]): PluginSecretTimestamps {
  const stamps: Record<string, string> = {};
  for (const { name, updatedAt } of status) {
    if (updatedAt !== null) {
      stamps[name] = updatedAt.toISOString();
    }
  }

  return stamps;
}

/**
 * The names writing `changes` over a unit's set secrets would change (#581),
 * in the order `write` applies them. A sent value always changes its secret,
 * even one equal to what is stored: values are never decrypted to compare. A
 * clear changes only a secret that is set. A writer that must judge the
 * change before it writes (a household's or a user's switch-on) asks this;
 * `write` answers by the same rule at the rows.
 */
export function changedSecretNames(changes: PluginSecretChanges, setNow: PluginSecretTimestamps): readonly string[] {
  return Object.keys(changes)
    .sort()
    .filter((name) => changes[name] !== null || Object.hasOwn(setNow, name));
}

/**
 * Throws for a sent secret value that is neither a string nor `null` (#581).
 * Validation refuses such a value first, so reaching here is a caller's bug;
 * the TypeError names the secret and never prints the value.
 */
export function assertSecretValueSent(name: string, value: unknown): asserts value is string | null {
  if (value !== null && typeof value !== 'string') {
    throw new TypeError(`Plugin secret '${name}' reached the write as a ${typeof value}, which validation refuses`);
  }
}

/**
 * What is wrong with a declared secret's sent value, or null for a valid
 * value or a clear of a secret the part does not require.
 */
function valueIssueOf(value: unknown, required: boolean): PluginSecretIssueKeyword | null {
  if (value === null) {
    return required ? 'secret-required-clear' : null;
  }

  if (typeof value !== 'string') {
    return 'secret-not-string';
  }

  if (value.length === 0) {
    return 'secret-empty';
  }

  return value.length > PLUGIN_SECRET_MAX_LENGTH ? 'secret-too-long' : null;
}
