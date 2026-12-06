import { DatabaseService, NotificationType, SystemRole } from '@bge/database';
import type {
  CreateNotificationInput,
  NotificationPayloadMap,
  PluginConsentRefPayload,
  PluginConsentUnitPayload,
} from '@bge/notifications-service';
import { NotificationsService } from '@bge/notifications-service';
import { Injectable, Logger } from '@nestjs/common';
import { chunk } from '../util/chunk';
import { logFailure } from '../util/log-failure';

/**
 * How many household ids one member read names, and how many rows one
 * `createMany` writes (#1645). An update can concern every household on a
 * server, so neither the read's id list nor the insert grows with it.
 */
export const CONSENT_NOTIFICATION_CHUNK = 1_000;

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

/** Household and user units in the shape one row builder reads them. */
interface ConsentUnits<H extends { readonly householdId: string }, U extends { readonly userId: string }> {
  readonly household: readonly H[];
  readonly user: readonly U[];
}

/**
 * The people a household unit's notification goes to: its household owners
 * and household admins, who answer for its consent (#1645).
 */
const HOUSEHOLD_CONSENT_ROLES: readonly SystemRole[] = [SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin];

/** Staging tells only the units that would owe: none is settled. */
const NONE_SETTLED: UnitsSettledNotice = { householdIds: [], userIds: [] };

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
 * settled: staging and activation build the lists from unique unit
 * enablements, and split them in two. The notifier still keeps only the first
 * entry for each unit, owing before settled, so the rule of one notification
 * per person per unit, and never both notices, holds whatever it's given. It
 * warns when it drops one, because that is a caller bug.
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
  async notifyStaged(ref: PluginConsentRefPayload, owing: UnitsOwingNotice): Promise<void> {
    try {
      const units = this.distinctUnits(ref, owing, NONE_SETTLED).owing;
      const recipients = await this.householdRecipients(units.household.map((unit) => unit.householdId));

      await this.write(
        ref,
        'staged-update',
        this.owedRows(NotificationType.PluginUpdateStaged, ref, units, recipients),
      );
    } catch (err) {
      logFailure(this.logger, `Failed to tell the consent units that ${refLabel(ref)} is staged: `, err);
    }
  }

  /**
   * PluginReviewPending to each owing unit's people, PluginUpdateActivated to
   * each settled unit's, in that order. A unit listed as both is told only
   * that it owes, so no unit hears both. Never rejects.
   */
  async notifyActivated(
    ref: PluginConsentRefPayload,
    owing: UnitsOwingNotice,
    settled: UnitsSettledNotice,
  ): Promise<void> {
    try {
      const units = this.distinctUnits(ref, owing, settled);

      // One read for both lists, which share no household by now.
      const recipients = await this.householdRecipients([
        ...units.owing.household.map((unit) => unit.householdId),
        ...units.settled.householdIds,
      ]);

      await this.write(
        ref,
        'review-pending',
        this.owedRows(NotificationType.PluginReviewPending, ref, units.owing, recipients),
      );
      await this.write(ref, 'update-activated', this.activatedRows(ref, units.settled, recipients));
    } catch (err) {
      logFailure(this.logger, `Failed to tell the consent units that ${refLabel(ref)} was activated: `, err);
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
    ref: PluginConsentRefPayload,
    owing: UnitsOwingNotice,
    recipients: ReadonlyMap<string, readonly HouseholdRecipient[]>,
  ): CreateNotificationInput<ConsentOwedType>[] {
    return unitRows(type, owing, recipients, (unit, where) => ({
      ...ref,
      ...where,
      permissionSlugs: [...unit.permissionSlugs],
    }));
  }

  /** One row per person per settled unit. */
  private activatedRows(
    ref: PluginConsentRefPayload,
    settled: UnitsSettledNotice,
    recipients: ReadonlyMap<string, readonly HouseholdRecipient[]>,
  ): CreateNotificationInput<typeof NotificationType.PluginUpdateActivated>[] {
    const units = {
      household: settled.householdIds.map((householdId) => ({ householdId })),
      user: settled.userIds.map((userId) => ({ userId })),
    };

    return unitRows(NotificationType.PluginUpdateActivated, units, recipients, (_unit, where) => ({
      ...ref,
      ...where,
    }));
  }

  /**
   * Writes the rows in chunks, in order. A failure is logged here, naming the
   * notice and how many rows had gone out, and not passed on, so the next
   * notice's write still runs.
   */
  private async write<T extends NotificationType>(
    ref: PluginConsentRefPayload,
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
      logFailure(
        this.logger,
        `Failed to write the ${kind} notifications for ${refLabel(ref)} after ${written} of ${rows.length}: `,
        err,
      );
      return;
    }

    if (written > 0) {
      this.logger.log(`Wrote ${written} ${kind} notifications for ${refLabel(ref)}`);
    }
  }

  /**
   * The first entry for each unit, owing before settled, so a unit that owes
   * is never also told it owes nothing. A dropped entry is a caller bug, so
   * it warns once with how many.
   */
  private distinctUnits(
    ref: PluginConsentRefPayload,
    owing: UnitsOwingNotice,
    settled: UnitsSettledNotice,
  ): { readonly owing: UnitsOwingNotice; readonly settled: UnitsSettledNotice } {
    const households = firstSeen<string>();
    const users = firstSeen<string>();
    const units = {
      owing: {
        household: owing.household.filter((unit) => households(unit.householdId)),
        user: owing.user.filter((unit) => users(unit.userId)),
      },
      settled: {
        householdIds: settled.householdIds.filter(households),
        userIds: settled.userIds.filter(users),
      },
    };
    const dropped = entryCount(owing, settled) - entryCount(units.owing, units.settled);

    if (dropped > 0) {
      this.logger.warn(
        `Dropped ${dropped} consent unit entries for ${refLabel(ref)} that were repeated or listed as both owing and settled; the callers list each unit once (#1645)`,
      );
    }

    return units;
  }
}

/**
 * One row per person per unit, household units first: each household unit's
 * household owners and household admins, then each user unit's user. Only
 * the payload differs between the notices, so `payloadOf` builds it from the
 * unit and the consent-scope fields every consent payload carries.
 */
function unitRows<
  T extends NotificationType,
  H extends { readonly householdId: string },
  U extends { readonly userId: string },
>(
  type: T,
  units: ConsentUnits<H, U>,
  recipients: ReadonlyMap<string, readonly HouseholdRecipient[]>,
  payloadOf: (unit: H | U, where: PluginConsentUnitPayload) => NotificationPayloadMap[T],
): CreateNotificationInput<T>[] {
  const rows: CreateNotificationInput<T>[] = [];

  for (const unit of units.household) {
    for (const { userId, householdName } of recipients.get(unit.householdId) ?? []) {
      rows.push({
        userId,
        type,
        payload: payloadOf(unit, { consentScope: 'household', householdId: unit.householdId, householdName }),
      });
    }
  }

  for (const unit of units.user) {
    rows.push({ userId: unit.userId, type, payload: payloadOf(unit, { consentScope: 'user' }) });
  }

  return rows;
}

/** The plugin and version as a log line names them. */
function refLabel(ref: PluginConsentRefPayload): string {
  return `${ref.pluginSlug} ${ref.version}`;
}

/** A filter that keeps an id the first time it sees it. */
function firstSeen<T>(): (id: T) => boolean {
  const seen = new Set<T>();

  return (id) => {
    if (seen.has(id)) {
      return false;
    }

    seen.add(id);
    return true;
  };
}

/** How many unit entries the two lists hold. */
function entryCount(owing: UnitsOwingNotice, settled: UnitsSettledNotice): number {
  return owing.household.length + owing.user.length + settled.householdIds.length + settled.userIds.length;
}
