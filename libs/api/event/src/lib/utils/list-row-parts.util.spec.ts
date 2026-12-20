import type { Prisma } from '@bge/database';
import { EventStatus, OccurrenceStatus } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, makeEvent, makeEventOccurrence, makeEventPolicy } from '@bge/testing';
import { OCCURRENCE_ORDER } from '../constants/occurrence-order.constant';
import type { LiveClock } from '../occurrence/live-state';
import { DEFAULT_LIVE_DATE_AUTO_END_HOURS, DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START } from '../occurrence/live-state';
import { POLICY_VIEW_INCLUDE, toEventPolicyView } from '../policy/policy-view';
import { EVENT_STATUS_DATE_SELECT } from './event-status.util';
import type { ListPartsWhere } from './list-row-parts.util';
import { withListRowParts } from './list-row-parts.util';

const now = new Date('2026-11-01T12:00:00Z');
const hoursFromNow = (hours: number) => new Date(now.getTime() + hours * 60 * 60 * 1000);

const clock: LiveClock = {
  autoEndHours: DEFAULT_LIVE_DATE_AUTO_END_HOURS,
  now,
  selfCheckInHoursBeforeStart: DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START,
};

/** The ceilings a service hands over, as sentinels: what the helper does with them is the point. */
const OCCURRENCES_WHERE = { id: 'sentinel-occurrences' } satisfies Prisma.EventOccurrenceWhereInput;
const POLICIES_WHERE = { id: 'sentinel-policies' } satisfies Prisma.EventPolicyWhereInput;

/** A policy row as the view's include reads it: no allowed lists. */
const policyRow = (eventId: string) => ({
  ...makeEventPolicy(eventId),
  allowedPlatformTypes: [],
  allowedPlatforms: [],
  allowedCategories: [],
});

/**
 * #1026. A list row's dates and policy are each read under their own type's
 * ceiling, in a top-level read of their own, as `GET /events/:id` reads them.
 */
describe('withListRowParts (#1026)', () => {
  let db: MockDatabaseService;
  let partsWhere: { occurrences: jest.Mock; policies: jest.Mock };

  const read = (events: ReturnType<typeof makeEvent>[]) =>
    withListRowParts(db as unknown as Prisma.TransactionClient, events, partsWhere as ListPartsWhere, clock);

  beforeEach(() => {
    db = createMockDatabaseService();
    db.eventOccurrence.findMany.mockResolvedValue([]);
    db.eventPolicy.findMany.mockResolvedValue([]);
    partsWhere = {
      occurrences: jest.fn().mockReturnValue(OCCURRENCES_WHERE),
      policies: jest.fn().mockReturnValue(POLICIES_WHERE),
    };
  });

  it("reads the dates and the policies under the ceilings built from the page's ids, in page order", async () => {
    await read([makeEvent({ id: 'b' }), makeEvent({ id: 'a' })]);

    expect(partsWhere.occurrences).toHaveBeenCalledWith(['b', 'a']);
    expect(partsWhere.policies).toHaveBeenCalledWith(['b', 'a']);
    expect(db.eventOccurrence.findMany).toHaveBeenCalledWith({ where: OCCURRENCES_WHERE, orderBy: OCCURRENCE_ORDER });
    expect(db.eventPolicy.findMany).toHaveBeenCalledWith({ where: POLICIES_WHERE, include: POLICY_VIEW_INCLUDE });
  });

  // The status is a fact about the event, so it comes from every date, read
  // with no ceiling, as on `GET /events/:id` (#795). An actor whose ceiling
  // hides the dates would otherwise see a status the event doesn't have.
  it('works out the status from every date, read with no ceiling, while serving only the dates the ceiling admits', async () => {
    const ahead = makeEventOccurrence({
      eventId: 'a',
      status: OccurrenceStatus.Confirmed,
      startDate: hoursFromNow(2),
      endDate: null,
    });
    db.eventOccurrence.findMany.mockImplementation(((args: Prisma.EventOccurrenceFindManyArgs) =>
      Promise.resolve(args.where === OCCURRENCES_WHERE ? [] : [ahead])) as never);

    const [row] = await read([makeEvent({ id: 'a' })]);

    expect(db.eventOccurrence.findMany).toHaveBeenCalledWith({
      where: { eventId: { in: ['a'] } },
      select: { ...EVENT_STATUS_DATE_SELECT, eventId: true },
    });
    expect(row.occurrences).toEqual([]);
    expect(row.status).toBe(EventStatus.Scheduled);
  });

  it('serves each row its own dates with their live state, and its policy as the view', async () => {
    const dateA = makeEventOccurrence({ eventId: 'a', startDate: hoursFromNow(2), endDate: null });
    const dateB = makeEventOccurrence({ eventId: 'b', startDate: hoursFromNow(4), endDate: null });
    db.eventOccurrence.findMany.mockResolvedValue([dateA, dateB] as never);
    const policyB = policyRow('b');
    db.eventPolicy.findMany.mockResolvedValue([policyB] as never);

    const [a, b] = await read([makeEvent({ id: 'a' }), makeEvent({ id: 'b' })]);

    expect(a.occurrences.map(({ id }) => id)).toEqual([dateA.id]);
    expect(a.occurrences[0]).toHaveProperty('liveState');
    expect(b.occurrences.map(({ id }) => id)).toEqual([dateB.id]);
    expect(b.policy).toEqual(toEventPolicyView(policyB as never));
  });

  // The grouping appends to each event's bucket rather than copying it per
  // date (#1026), and must keep the read's order within an event.
  it("keeps each event's dates in the order they were read, when events interleave", async () => {
    const dates = [
      makeEventOccurrence({ eventId: 'a', startDate: hoursFromNow(1), endDate: null }),
      makeEventOccurrence({ eventId: 'b', startDate: hoursFromNow(2), endDate: null }),
      makeEventOccurrence({ eventId: 'a', startDate: hoursFromNow(3), endDate: null }),
      makeEventOccurrence({ eventId: 'a', startDate: hoursFromNow(4), endDate: null }),
    ];
    db.eventOccurrence.findMany.mockResolvedValue(dates as never);

    const [a, b] = await read([makeEvent({ id: 'a' }), makeEvent({ id: 'b' })]);

    expect(a.occurrences.map(({ id }) => id)).toEqual([dates[0].id, dates[2].id, dates[3].id]);
    expect(b.occurrences.map(({ id }) => id)).toEqual([dates[1].id]);
  });

  // An event whose policy the ceiling hides, or that has none, is served
  // `policy: null`, never a missing key.
  it('serves null for a row whose policy the read did not return', async () => {
    const [row] = await read([makeEvent({ id: 'a' })]);

    expect(row).toHaveProperty('policy', null);
  });

  it('keeps the rows in the order they were given', async () => {
    const rows = await read([makeEvent({ id: 'c' }), makeEvent({ id: 'a' }), makeEvent({ id: 'b' })]);

    expect(rows.map(({ id }) => id)).toEqual(['c', 'a', 'b']);
  });

  it('reads nothing for an empty page', async () => {
    await expect(read([])).resolves.toEqual([]);
    expect(db.eventOccurrence.findMany).not.toHaveBeenCalled();
    expect(db.eventPolicy.findMany).not.toHaveBeenCalled();
  });
});
