import type { EventAvailabilityVote, EventOccurrence } from '@bge/database';
import { Action, AvailabilityResponse, OccurrenceStatus, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import { ListScopeNotComposedError } from '@bge/shared';
import { createTestingModuleWithDb, makeEventOccurrence, paginationQuery } from '@bge/testing';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DECORATORS } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { ClsServiceManager } from 'nestjs-cls';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { OCCURRENCE_LIVE_DESCRIPTION } from './constants/occurrence-descriptions.constant';
import { EventOccurrenceController } from './event-occurrence.controller';
import { EventOccurrenceService } from './event-occurrence.service';
import type { AvailabilitySummary } from './interfaces';
import { OccurrenceLiveState } from './live-state';
import type { OccurrenceDetail } from './occurrence-detail';

describe('EventOccurrenceController', () => {
  let controller: EventOccurrenceController;
  let service: jest.Mocked<
    Pick<
      EventOccurrenceService,
      | 'getOccurrences'
      | 'getOccurrence'
      | 'addOccurrence'
      | 'updateOccurrence'
      | 'removeOccurrence'
      | 'confirmOccurrence'
      | 'declineOccurrence'
      | 'cancelOccurrence'
      | 'submitAvailability'
      | 'getAvailabilitySummary'
    >
  >;

  beforeEach(async () => {
    service = {
      getOccurrences: jest.fn(),
      getOccurrence: jest.fn(),
      addOccurrence: jest.fn(),
      updateOccurrence: jest.fn(),
      removeOccurrence: jest.fn(),
      confirmOccurrence: jest.fn(),
      declineOccurrence: jest.fn(),
      cancelOccurrence: jest.fn(),
      submitAvailability: jest.fn(),
      getAvailabilitySummary: jest.fn(),
    } satisfies Partial<jest.Mocked<EventOccurrenceService>> as typeof service;

    const { module } = await createTestingModuleWithDb({
      controllers: [EventOccurrenceController],
      providers: [
        { provide: EventOccurrenceService, useValue: service },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
      overrideGuards: [PoliciesGuard],
    });

    controller = module.get(EventOccurrenceController);
  });

  afterEach(() => jest.clearAllMocks());

  /** The one policy handler on `handler`, asked of an ability that records the question. */
  const askedBy = (handler: object) => {
    const handlers = Reflect.getMetadata(CHECK_POLICIES_KEY, handler) as Array<(ability: AppAbility) => boolean>;
    const can = jest.fn().mockReturnValue(true);

    expect(handlers).toHaveLength(1);
    handlers[0]({ can } as unknown as AppAbility);

    return can.mock.calls;
  };

  // Each status change checks the column its route writes, since `status` is
  // in all three permissions' lists and can't tell them apart (#979).
  describe.each([
    ['confirm', EventOccurrenceController.prototype.confirm, 'confirmedAt'],
    ['decline', EventOccurrenceController.prototype.decline, 'declinedAt'],
    ['cancel', EventOccurrenceController.prototype.cancel, 'cancelledAt'],
  ])('%s permission check', (_, handler, field) => {
    it(`asks for update on the date's ${field} column (#979)`, () => {
      expect(askedBy(handler)).toEqual([[Action.update, ResourceType.EventOccurrence, field]]);
    });
  });

  // Every route that answers with a date says what its live fields mean,
  // since the server works them out and a client can't see how (#1747).
  it.each([
    'getOccurrences',
    'getOccurrence',
    'addOccurrence',
    'updateOccurrence',
    'removeOccurrence',
    'confirm',
    'decline',
    'cancel',
    'getAvailabilitySummary',
  ] as const)('documents liveState and endsAt on %s (#1747)', (name) => {
    const operation = Reflect.getMetadata(DECORATORS.API_OPERATION, EventOccurrenceController.prototype[name]) as {
      description: string;
    };

    expect(operation.description).toContain(OCCURRENCE_LIVE_DESCRIPTION);
  });

  // These POST routes set no status of their own, so Nest answers 201, and
  // the document says so: a client generated from it expects the code the
  // route sends (#1747).
  it.each(['confirm', 'decline', 'cancel', 'submitAvailability'] as const)(
    'documents the 201 that %s answers (#1747)',
    (name) => {
      const handler = EventOccurrenceController.prototype[name];
      const responses = Reflect.getMetadata(DECORATORS.API_RESPONSE, handler) as Record<string, unknown>;

      expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBeUndefined();
      expect(responses).toHaveProperty(String(Http.Created));
      expect(responses).not.toHaveProperty(String(Http.Ok));
    },
  );

  // A permission bound only to status columns passed a field-less check, and
  // the edit got as far as the write's ceiling before it was refused (#979).
  describe('update permission check', () => {
    /** Whether the edit route's check passes an ability admitting only `fields`. */
    const passesWith = (fields: string[]) => {
      const [handler] = Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        EventOccurrenceController.prototype.updateOccurrence,
      ) as Array<(ability: AppAbility) => boolean>;
      const can = (_action: Action, _type: ResourceType, field?: string) =>
        field !== undefined && fields.includes(field);

      return handler({ can } as unknown as AppAbility);
    };

    it.each(['label', 'startDate', 'endDate', 'location', 'sortOrder'])('passes a permission covering %s', (field) => {
      expect(passesWith([field])).toBe(true);
    });

    it('refuses a permission bound only to status columns, such as the cancel', () => {
      expect(passesWith(['status', 'cancelledAt', 'cancelledById', 'cancelReason'])).toBe(false);
    });
  });

  describe('getOccurrences', () => {
    it('delegates with the paging and wraps the rows in the envelope', async () => {
      const occurrences = [stubOccDetail(), stubOccDetail()];
      service.getOccurrences.mockResolvedValue({ rows: occurrences, total: 2 });

      const pagination = paginationQuery({ limit: 10 });
      const result = await firstValueFrom(controller.getOccurrences('event-1', pagination));

      expect(service.getOccurrences).toHaveBeenCalledWith('event-1', pagination);
      expect(result).toEqual({
        occurrences,
        pagination: { page: 1, limit: 10, total: 2, totalPages: 1, hasMore: false },
      });
    });

    // #372: a nested list is still a list. `total` is what tells a client there
    // are more dates than the page it received.
    it('reports more pages when the event has more occurrences than one page', async () => {
      service.getOccurrences.mockResolvedValue({ rows: [stubOccDetail()], total: 12 });

      const result = await firstValueFrom(controller.getOccurrences('event-1', paginationQuery({ limit: 5 })));

      expect(result).toEqual(
        expect.objectContaining({
          pagination: { page: 1, limit: 5, total: 12, totalPages: 3, hasMore: true },
        }),
      );
    });

    // The service composes the `EventOccurrence` scope; the envelope is where
    // the guard checks for it, under the resource type the handler passes.
    // Built inside a request with nothing composed, it must fail. A handler
    // declaring `Unscoped` would pass here instead, which switches the guard
    // off for that route without a sound.
    //
    // The failure has to name `EventOccurrence` itself. The three event lists
    // left the sweep together, so a handler passing a sibling's type fails
    // here too, and in a real request answers 500.
    it('builds its envelope under the EventOccurrence scope guard', async () => {
      service.getOccurrences.mockResolvedValue({ rows: [], total: 0 });

      const envelope = ClsServiceManager.getClsService().runWith({}, () =>
        firstValueFrom(controller.getOccurrences('event-1', paginationQuery({ limit: 10 }))),
      );

      await expect(envelope).rejects.toThrow(ListScopeNotComposedError);
      await expect(envelope).rejects.toThrow(`intrinsic scope for '${ResourceType.EventOccurrence}'`);
    });
  });

  describe('getOccurrence', () => {
    it('delegates and wraps in { occurrence }', async () => {
      const occ = stubOccDetail({ id: 'occ-42' });
      service.getOccurrence.mockResolvedValue(occ);

      const result = await firstValueFrom(controller.getOccurrence('event-1', 'occ-42'));

      expect(service.getOccurrence).toHaveBeenCalledWith('event-1', 'occ-42');
      expect(result).toEqual({ occurrence: occ });
    });
  });

  describe('addOccurrence', () => {
    it('delegates and returns { message, occurrence }', async () => {
      const created = stubOccDetail({ id: 'occ-new' });
      service.addOccurrence.mockResolvedValue(created);

      const dto = { startDate: new Date() };
      const result = await firstValueFrom(controller.addOccurrence('event-1', dto));

      expect(service.addOccurrence).toHaveBeenCalledWith('event-1', dto);
      expect(result).toEqual({
        message: t('success.occurrence.added'),
        occurrence: created,
      });
    });
  });

  describe('updateOccurrence', () => {
    it('delegates and returns updated occurrence', async () => {
      const updated = stubOccDetail({ label: 'Updated' });
      service.updateOccurrence.mockResolvedValue(updated);

      const result = await firstValueFrom(controller.updateOccurrence('event-1', 'occ-1', { label: 'Updated' }));

      expect(service.updateOccurrence).toHaveBeenCalledWith('event-1', 'occ-1', { label: 'Updated' });
      expect(result).toEqual({
        message: t('success.occurrence.updated'),
        occurrence: updated,
      });
    });
  });

  describe('removeOccurrence', () => {
    it('delegates and returns removed occurrence', async () => {
      const removed = stubOccDetail({ id: 'occ-del' });
      service.removeOccurrence.mockResolvedValue(removed);

      const result = await firstValueFrom(controller.removeOccurrence('event-1', 'occ-del'));

      expect(service.removeOccurrence).toHaveBeenCalledWith('event-1', 'occ-del');
      expect(result).toEqual({
        message: t('success.occurrence.removed'),
        occurrence: removed,
      });
    });
  });

  describe('confirm', () => {
    it('delegates to confirmOccurrence', async () => {
      const confirmed = stubOccDetail({ status: OccurrenceStatus.Confirmed });
      service.confirmOccurrence.mockResolvedValue(confirmed);

      const result = await firstValueFrom(controller.confirm('event-1', 'occ-1'));

      expect(service.confirmOccurrence).toHaveBeenCalledWith('event-1', 'occ-1');
      expect(result).toEqual({
        message: t('success.occurrence.confirmed'),
        occurrence: confirmed,
      });
    });
  });

  describe('decline', () => {
    it('delegates to declineOccurrence', async () => {
      const declined = stubOccDetail({ status: OccurrenceStatus.Declined });
      service.declineOccurrence.mockResolvedValue(declined);

      const result = await firstValueFrom(controller.decline('event-1', 'occ-1'));

      expect(service.declineOccurrence).toHaveBeenCalledWith('event-1', 'occ-1');
      expect(result).toEqual({
        message: t('success.occurrence.declined'),
        occurrence: declined,
      });
    });
  });

  describe('cancel', () => {
    it('delegates to cancelOccurrence', async () => {
      const cancelled = stubOccDetail({ status: OccurrenceStatus.Cancelled });
      service.cancelOccurrence.mockResolvedValue(cancelled);

      const result = await firstValueFrom(controller.cancel('event-1', 'occ-1', { reason: 'rain' }));

      // The date's own reason (#795).
      expect(service.cancelOccurrence).toHaveBeenCalledWith('event-1', 'occ-1', 'rain');
      expect(result).toEqual({
        message: t('success.occurrence.cancelled'),
        occurrence: cancelled,
      });
    });
  });

  describe('submitAvailability', () => {
    it('delegates to the service (attendee resolution is service-side)', async () => {
      const vote = {
        id: 'av-1',
        response: AvailabilityResponse.Available,
      } as EventAvailabilityVote;
      service.submitAvailability.mockResolvedValue(vote);

      const result = await firstValueFrom(
        controller.submitAvailability('event-1', 'occ-1', {
          response: AvailabilityResponse.Available,
        }),
      );

      expect(service.submitAvailability).toHaveBeenCalledWith('event-1', 'occ-1', {
        response: AvailabilityResponse.Available,
      });
      expect(result).toEqual({
        message: t('success.occurrence.availability_recorded'),
        vote,
      });
    });
  });

  describe('getAvailabilitySummary', () => {
    it('delegates and wraps in { summary }', async () => {
      const summary: AvailabilitySummary = {
        attendees: {
          total: 4,
          registered: 3,
          guests: 1,
          byStatus: { attending: 2, invited: 1, maybe: 1, notAttending: 0 },
        },
        eligibleVoters: 3,
        occurrences: [
          {
            occurrenceId: 'occ-1',
            label: 'Saturday',
            startDate: null,
            endDate: null,
            status: OccurrenceStatus.Proposed,
            liveState: OccurrenceLiveState.NotOpen,
            endsAt: null,
            available: 3,
            maybe: 1,
            unavailable: 0,
            totalVotes: 4,
            pendingVotes: 0,
            participationRate: 1,
            voters: [],
          },
        ],
      };
      service.getAvailabilitySummary.mockResolvedValue(summary);

      const result = await firstValueFrom(controller.getAvailabilitySummary('event-1'));

      expect(service.getAvailabilitySummary).toHaveBeenCalledWith('event-1');
      expect(result).toEqual({ summary });
    });
  });
});

/** An occurrence as every occurrence route serves it, with its policy, votes, games and live state (#1747). */
function stubOccDetail(overrides: Partial<EventOccurrence> = {}): OccurrenceDetail {
  return {
    ...makeEventOccurrence({ eventId: 'event-1', ...overrides }),
    endsAt: null,
    liveState: OccurrenceLiveState.NotOpen,
    policy: null,
    availabilityVotes: [],
    games: [],
  };
}
