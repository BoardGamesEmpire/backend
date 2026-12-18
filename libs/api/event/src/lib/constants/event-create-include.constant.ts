import type { Event, EventOccurrence, Prisma } from '@bge/database';
import type { LiveFields } from '../occurrence/live-state';
import type { EventPolicyView } from '../policy/policy-view';

/**
 * Each attendee as `POST /events` returns them: with their role. The read
 * orders them by `ATTENDEE_ORDER`, in the order they joined.
 */
export const EVENT_CREATE_ATTENDEE_INCLUDE = {
  role: {
    include: {
      role: { select: { id: true, name: true } },
    },
  },
} as const satisfies Prisma.EventAttendeeInclude;

/**
 * What `POST /events` returns, for the create and its replay alike: the event,
 * and its dates, attendees and policy, each read under its own read ceiling
 * (#1026), as `GET /events/:id` reads them. The policy is served as the
 * `EventPolicyView` (#1268), the shape every policy answer has. Each date
 * carries its live state, worked out on read (#1747).
 */
export type CreatedEvent = Event & {
  attendees: Prisma.EventAttendeeGetPayload<{ include: typeof EVENT_CREATE_ATTENDEE_INCLUDE }>[];
  occurrences: (EventOccurrence & LiveFields)[];
  policy: EventPolicyView | null;
};
