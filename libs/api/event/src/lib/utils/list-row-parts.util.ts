import type { Event, EventOccurrence, EventStatus, Prisma } from '@bge/database';
import { OCCURRENCE_ORDER } from '../constants/occurrence-order.constant';
import type { LiveClock, LiveFields } from '../occurrence/live-state';
import { withLiveState } from '../occurrence/live-state';
import type { EventPolicyView } from '../policy/policy-view';
import { POLICY_VIEW_INCLUDE, toEventPolicyView } from '../policy/policy-view';
import type { EventStatusDate } from './event-status.util';
import { EVENT_STATUS_DATE_SELECT, withEventStatus } from './event-status.util';

/**
 * The read ceilings a list's rows take their parts under (#1026), each bound
 * to the page's event ids. A service builds them through `ScopeComposer`, so
 * a deny-all ceiling sits in a top-level `where`, the one place it is
 * enforced (#559).
 */
export interface ListPartsWhere {
  occurrences(eventIds: readonly string[]): Prisma.EventOccurrenceWhereInput;
  policies(eventIds: readonly string[]): Prisma.EventPolicyWhereInput;
}

/** A list row's event with its parts: the dates and policy the actor may read, and the status. */
export type EventWithListParts<T extends Event> = T & {
  occurrences: (EventOccurrence & LiveFields)[];
  policy: EventPolicyView | null;
  status: EventStatus;
};

/**
 * Each event of a page with its dates and policy, each read under its own
 * type's ceiling, as `GET /events/:id` reads them (#560, #1026). Embedded in
 * the event read, they went to whoever could read the event, such as an API
 * key scoped to events that holds no read on either.
 *
 * Three reads on the caller's transaction, so the parts describe the page's
 * snapshot:
 *
 * - the dates under the occurrence ceiling, which are the ones served;
 * - the policies under the policy ceiling, served as the `EventPolicyView`
 *   the event read serves, `null` where the ceiling hid it or there is none;
 * - every date's status columns with no ceiling, for each row's `status`. The
 *   status is a fact about the event, so whoever may list the event gets it,
 *   whatever their occurrence ceiling (#795).
 *
 * Rows keep the order they were given in.
 */
export async function withListRowParts<T extends Event>(
  tx: Prisma.TransactionClient,
  events: readonly T[],
  partsWhere: ListPartsWhere,
  clock: LiveClock,
): Promise<EventWithListParts<T>[]> {
  if (events.length === 0) {
    return [];
  }

  const ids = events.map(({ id }) => id);

  const occurrences = await tx.eventOccurrence.findMany({
    where: partsWhere.occurrences(ids),
    orderBy: OCCURRENCE_ORDER,
  });

  const policies = await tx.eventPolicy.findMany({ where: partsWhere.policies(ids), include: POLICY_VIEW_INCLUDE });

  const statusDates = await tx.eventOccurrence.findMany({
    where: { eventId: { in: ids } },
    select: { ...EVENT_STATUS_DATE_SELECT, eventId: true },
  });

  const datesByEvent = groupByEvent(occurrences);
  const statusDatesByEvent = groupByEvent<EventStatusDate & { eventId: string }>(statusDates);
  const policyByEvent = new Map(policies.map((policy) => [policy.eventId, toEventPolicyView(policy)]));

  return events.map((event) => ({
    ...withEventStatus(event, statusDatesByEvent.get(event.id) ?? [], clock),
    occurrences: (datesByEvent.get(event.id) ?? []).map((date) => withLiveState(date, clock)),
    policy: policyByEvent.get(event.id) ?? null,
  }));
}

function groupByEvent<T extends { eventId: string }>(rows: readonly T[]): ReadonlyMap<string, T[]> {
  const byEvent = new Map<string, T[]>();

  for (const row of rows) {
    const bucket = byEvent.get(row.eventId);
    if (bucket) {
      bucket.push(row);
    } else {
      byEvent.set(row.eventId, [row]);
    }
  }

  return byEvent;
}
