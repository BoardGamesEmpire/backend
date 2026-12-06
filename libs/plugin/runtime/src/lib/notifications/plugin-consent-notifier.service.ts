import { DatabaseService, NotificationType, SystemRole } from '@bge/database';
import type { CreateNotificationInput } from '@bge/notifications-service';
import { NotificationsService } from '@bge/notifications-service';
import { Injectable, Logger } from '@nestjs/common';
import { inspect } from 'node:util';
import { chunk } from '../util/chunk';

/**
 * How many household ids one member read names, and how many rows one
 * `createMany` writes (#1645). An update can concern every household on a
 * server, so neither the read's id list nor the insert grows with it.
 */
export const CONSENT_NOTIFICATION_CHUNK = 1_000;

/** The plugin and the version a consent notification is about (#1645). */
export interface ConsentNoticeRelease {
  /** Its display name in the server's default locale, worked out by the caller. */
  readonly pluginName: string;

  readonly pluginSlug: string;
  readonly version: string;
}

/** A household consent unit and the permissions it would owe or owes, in manifest order (#1645). */
export interface HouseholdUnitOwing {
  readonly householdId: string;
  readonly permissionSlugs: readonly string[];
}

/** A user consent unit and the permissions it would owe or owes, in manifest order (#1645). */
export interface UserUnitOwing {
  readonly permissionSlugs: readonly string[];
  readonly userId: string;
}

/** The switched-on consent units that owe, or would owe, re-consent (#1645). */
export interface UnitsOwingNotice {
  readonly household: readonly HouseholdUnitOwing[];
  readonly user: readonly UserUnitOwing[];
}

/** The switched-on consent units an activation asked nothing new of (#1645). */
export interface UnitsSettledNotice {
  readonly householdIds: readonly string[];
  readonly userIds: readonly string[];
}

/** The two types that list the permissions a unit owes. */
type ConsentOwedType = typeof NotificationType.PluginUpdateStaged | typeof NotificationType.PluginReviewPending;

/** Which of the three notices a write carries, as its log lines name it. */
type ConsentNoticeKind = 'staged-update' | 'review-pending' | 'update-activated';

/** A household owner or household admin of a live household, as a notification names them. */
interface HouseholdRecipient {
  readonly householdName: string;
  readonly userId: string;
}

/**
 * The people a household unit's notification goes to: its household owners
 * and household admins, who answer for its consent (#1645).
 */
const HOUSEHOLD_CONSENT_ROLES: readonly SystemRole[] = [SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin];

/**
 * Tells the people of each consent unit what a plugin update asks of it
 * (#1645): when the update is staged, the units that would owe re-consent if
 * it were activated; on activation, review pending to the units that owe and
 * update activated to the ones that owe nothing.
 *
 * A household unit's people are its household owners and household admins,
 * a user unit's person is its user, and each gets one notification per unit,
 * so an admin of two households gets two. The Server unit is never told: its
 * server admins stage and approve the update themselves.
 *
 * The callers list each unit once, and on activation no unit as both owing and
 * settled: staging and activation build the lists from unique unit rows, and
 * split them in two. The notifier still drops a repeated entry, and a settled
 * entry that also owes, so the rule of one notification per person per unit,
 * and never both notices, holds whatever it's given. It warns when it drops
 * one, because that is a caller bug.
 *
 * Batched rather than one listener per unit event: the household owners and
 * household admins of every household concerned are read in chunks of
 * CONSENT_NOTIFICATION_CHUNK ids, and the rows go out in `createMany` calls
 * of the same size, so the queries grow with the chunk count, not the unit
 * count.
 *
 * It's called after the stage or the activation has committed, so it never
 * rejects: it logs its own failure and resolves, and the notifications are
 * lost rather than the update they report. Each notice's write fails on its
 * own, so a failed review-pending write still lets update activated go out.
 * A write that fails partway keeps the chunks already written.
 */
@Injectable()
export class PluginConsentNotifier {
  private readonly logger = new Logger(PluginConsentNotifier.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly notifications: NotificationsService,
  ) {}

  /** PluginUpdateStaged to the people of each owing unit. Never rejects. */
  async notifyStaged(release: ConsentNoticeRelease, owing: UnitsOwingNotice): Promise<void> {
    try {
      const { units, dropped } = distinctOwing(owing);
      this.warnDropped(release, dropped);

      const recipients = await this.householdRecipients(units.household.map((unit) => unit.householdId));
      await this.write(
        release,
        'staged-update',
        this.owedRows(NotificationType.PluginUpdateStaged, release, units, recipients),
      );
    } catch (err) {
      this.logFailure(`Failed to tell the consent units that ${describe(release)} is staged: `, err);
    }
  }

  /**
   * PluginReviewPending to each owing unit's people, PluginUpdateActivated to
   * each settled unit's, in that order. A unit listed as both is told only
   * that it owes, so no unit hears both. Never rejects.
   */
  async notifyActivated(
    release: ConsentNoticeRelease,
    owing: UnitsOwingNotice,
    settled: UnitsSettledNotice,
  ): Promise<void> {
    try {
      const { units, dropped: droppedOwing } = distinctOwing(owing);
      const { units: settledUnits, dropped: droppedSettled } = distinctSettled(settled, units);
      this.warnDropped(release, droppedOwing + droppedSettled);

      // One read for both lists, which share no household by now.
      const recipients = await this.householdRecipients([
        ...units.household.map((unit) => unit.householdId),
        ...settledUnits.householdIds,
      ]);

      await this.write(
        release,
        'review-pending',
        this.owedRows(NotificationType.PluginReviewPending, release, units, recipients),
      );
      await this.write(release, 'update-activated', this.activatedRows(release, settledUnits, recipients));
    } catch (err) {
      this.logFailure(`Failed to tell the consent units that ${describe(release)} was activated: `, err);
    }
  }

  /**
   * The household owners and household admins of each live household named,
   * by household id. A deleted household is left out: its members keep their
   * rows through a soft delete, but it runs no plugin.
   */
  private async householdRecipients(householdIds: readonly string[]): Promise<Map<string, HouseholdRecipient[]>> {
    const byHousehold = new Map<string, HouseholdRecipient[]>();

    for (const ids of chunk(householdIds, CONSENT_NOTIFICATION_CHUNK)) {
      const rows = await this.db.householdMember.findMany({
        where: {
          householdId: { in: ids },
          household: { deletedAt: null },
          role: { role: { name: { in: [...HOUSEHOLD_CONSENT_ROLES] } } },
        },
        select: { userId: true, householdId: true, household: { select: { name: true } } },
      });

      for (const row of rows) {
        const recipients = byHousehold.get(row.householdId) ?? [];
        recipients.push({ userId: row.userId, householdName: row.household.name });
        byHousehold.set(row.householdId, recipients);
      }
    }

    return byHousehold;
  }

  /** One row per person per owing unit, each listing what that unit owes. */
  private owedRows(
    type: ConsentOwedType,
    release: ConsentNoticeRelease,
    owing: UnitsOwingNotice,
    recipients: ReadonlyMap<string, readonly HouseholdRecipient[]>,
  ): CreateNotificationInput<ConsentOwedType>[] {
    const rows: CreateNotificationInput<ConsentOwedType>[] = [];

    for (const unit of owing.household) {
      for (const { userId, householdName } of recipients.get(unit.householdId) ?? []) {
        rows.push({
          userId,
          type,
          payload: {
            ...releaseRef(release),
            scope: 'household',
            householdId: unit.householdId,
            householdName,
            permissionSlugs: [...unit.permissionSlugs],
          },
        });
      }
    }

    for (const unit of owing.user) {
      rows.push({
        userId: unit.userId,
        type,
        payload: { ...releaseRef(release), scope: 'user', permissionSlugs: [...unit.permissionSlugs] },
      });
    }

    return rows;
  }

  /** One row per person per settled unit. */
  private activatedRows(
    release: ConsentNoticeRelease,
    settled: UnitsSettledNotice,
    recipients: ReadonlyMap<string, readonly HouseholdRecipient[]>,
  ): CreateNotificationInput<typeof NotificationType.PluginUpdateActivated>[] {
    const type = NotificationType.PluginUpdateActivated;
    const rows: CreateNotificationInput<typeof type>[] = [];

    for (const householdId of settled.householdIds) {
      for (const { userId, householdName } of recipients.get(householdId) ?? []) {
        rows.push({
          userId,
          type,
          payload: { ...releaseRef(release), scope: 'household', householdId, householdName },
        });
      }
    }

    for (const userId of settled.userIds) {
      rows.push({ userId, type, payload: { ...releaseRef(release), scope: 'user' } });
    }

    return rows;
  }

  /**
   * Writes the rows in chunks, in order. A failure is logged here, naming the
   * notice and how many rows had gone out, and not passed on, so the next
   * notice's write still runs.
   */
  private async write<T extends NotificationType>(
    release: ConsentNoticeRelease,
    kind: ConsentNoticeKind,
    rows: CreateNotificationInput<T>[],
  ): Promise<void> {
    let written = 0;

    try {
      for (const part of chunk(rows, CONSENT_NOTIFICATION_CHUNK)) {
        await this.notifications.createMany(part);
        written += part.length;
      }
    } catch (err) {
      this.logFailure(
        `Failed to write the ${kind} notifications for ${describe(release)} after ${written} of ${rows.length}: `,
        err,
      );
      return;
    }

    if (written > 0) {
      this.logger.log(`Wrote ${written} ${kind} notifications for ${describe(release)}`);
    }
  }

  /** A caller listed a unit twice, or as both owing and settled: the notifier dropped the extra entries. */
  private warnDropped(release: ConsentNoticeRelease, dropped: number): void {
    if (dropped > 0) {
      this.logger.warn(
        `Dropped ${dropped} consent unit entries for ${describe(release)} that were repeated or listed as both owing and settled; the callers list each unit once (#1645)`,
      );
    }
  }

  /**
   * nestjs-pino drops an Error passed as an argument, so its message and
   * stack go as text. Anything else is shown with `inspect`, which never
   * throws, unlike `String` on an object with no `toString`.
   */
  private logFailure(message: string, err: unknown): void {
    if (err instanceof Error) {
      this.logger.error(message + err.message, err.stack);
      return;
    }

    this.logger.error(message + inspect(err));
  }
}

/** The plugin and version as a log line names them. */
function describe(release: ConsentNoticeRelease): string {
  return `${release.pluginSlug} ${release.version}`;
}

/** The fields every plugin consent payload carries about the release. */
function releaseRef(release: ConsentNoticeRelease): { pluginName: string; pluginSlug: string; version: string } {
  return { pluginName: release.pluginName, pluginSlug: release.pluginSlug, version: release.version };
}

/** The owing units with each listed once, the first entry kept, and how many entries were dropped. */
function distinctOwing(owing: UnitsOwingNotice): { readonly dropped: number; readonly units: UnitsOwingNotice } {
  const household = uniqueBy(owing.household, (unit) => unit.householdId);
  const user = uniqueBy(owing.user, (unit) => unit.userId);
  const dropped = owing.household.length - household.length + owing.user.length - user.length;

  return { dropped, units: { household, user } };
}

/**
 * The settled units with each listed once and none that also owes, and how
 * many entries were dropped. A unit that owes is told so, never also that it
 * owes nothing.
 */
function distinctSettled(
  settled: UnitsSettledNotice,
  owing: UnitsOwingNotice,
): { readonly dropped: number; readonly units: UnitsSettledNotice } {
  const owingHouseholds = new Set(owing.household.map((unit) => unit.householdId));
  const owingUsers = new Set(owing.user.map((unit) => unit.userId));
  const householdIds = [...new Set(settled.householdIds)].filter((householdId) => !owingHouseholds.has(householdId));
  const userIds = [...new Set(settled.userIds)].filter((userId) => !owingUsers.has(userId));
  const dropped = settled.householdIds.length - householdIds.length + settled.userIds.length - userIds.length;

  return { dropped, units: { householdIds, userIds } };
}

/** The first entry for each key, in order. */
function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();

  return items.filter((item) => {
    const id = key(item);

    if (seen.has(id)) {
      return false;
    }

    seen.add(id);
    return true;
  });
}
