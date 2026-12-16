import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import { ListScopeNotComposedError } from '@bge/shared';
import { createTestingModuleWithDb, paginationQuery } from '@bge/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DECORATORS } from '@nestjs/swagger';
import { ClsServiceManager } from 'nestjs-cls';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START, OPEN_WINDOW_HOURS } from '../occurrence/live-state';
import type { CheckInView } from './check-in-view';
import { EventCheckInController } from './event-check-in.controller';
import { EventCheckInService } from './event-check-in.service';

/** A check-in as the routes serve it: the row, and the attendee it names (#1748). */
const served: CheckInView = {
  id: 'ci-1',
  occurrenceId: 'occ-1',
  attendeeId: 'att-1',
  checkedInAt: new Date('2026-12-12T18:00:00.000Z'),
  checkedInById: 'user-1',
  attendee: { id: 'att-1', status: 'Attending', guestName: null, user: null },
};

describe('EventCheckInController (#1748)', () => {
  let controller: EventCheckInController;
  let service: jest.Mocked<Pick<EventCheckInService, 'checkIn' | 'listCheckIns' | 'undoCheckIn'>>;

  beforeEach(async () => {
    service = {
      checkIn: jest.fn().mockResolvedValue(served),
      listCheckIns: jest.fn().mockResolvedValue({ rows: [served], total: 1 }),
      undoCheckIn: jest.fn().mockResolvedValue(served),
    };

    const { module } = await createTestingModuleWithDb({
      controllers: [EventCheckInController],
      providers: [
        { provide: EventCheckInService, useValue: service },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
      overrideGuards: [PoliciesGuard],
    });

    controller = module.get(EventCheckInController);
  });

  afterEach(() => jest.clearAllMocks());

  it('serves the routes under a date of an event (#1748)', () => {
    expect(Reflect.getMetadata('path', EventCheckInController)).toBe(
      'events/:eventId/occurrences/:occurrenceId/check-ins',
    );
  });

  // Each route asks for its action on a check-in by type; the service then
  // binds the check to the check-in itself (#458, #1748).
  it.each([
    { route: 'listCheckIns', action: Action.read },
    { route: 'checkIn', action: Action.create },
    { route: 'undoCheckIn', action: Action.delete },
  ] as const)('$route asks for $action on a check-in (#1748)', ({ route, action }) => {
    const handlers = Reflect.getMetadata(CHECK_POLICIES_KEY, EventCheckInController.prototype[route]) as Array<
      (ability: AppAbility) => boolean
    >;
    const can = jest.fn().mockReturnValue(true);

    expect(handlers).toHaveLength(1);
    handlers[0]({ can } as unknown as AppAbility);

    expect(can.mock.calls).toEqual([[action, ResourceType.EventCheckIn]]);
  });

  it('checkIn answers with the check-in and a message (#1748)', async () => {
    const answer = await firstValueFrom(controller.checkIn('event-1', 'occ-1', { attendeeId: 'att-1' }));

    expect(service.checkIn).toHaveBeenCalledWith('event-1', 'occ-1', { attendeeId: 'att-1' });
    expect(answer).toEqual({ message: t('success.event_check_in.checked_in'), checkIn: served });
  });

  it('undoCheckIn answers with the check-in it removed and a message (#1748)', async () => {
    const answer = await firstValueFrom(controller.undoCheckIn('event-1', 'occ-1', 'ci-1'));

    expect(service.undoCheckIn).toHaveBeenCalledWith('event-1', 'occ-1', 'ci-1');
    expect(answer).toEqual({ message: t('success.event_check_in.undone'), checkIn: served });
  });

  it('listCheckIns answers one page of check-ins in the pagination envelope (#1748)', async () => {
    const pagination = paginationQuery({ page: 1, limit: 10 });

    const answer = await firstValueFrom(controller.listCheckIns('event-1', 'occ-1', pagination));

    expect(service.listCheckIns).toHaveBeenCalledWith('event-1', 'occ-1', pagination);
    expect(answer).toEqual({
      checkIns: [served],
      pagination: { page: 1, limit: 10, total: 1, totalPages: 1, hasMore: false },
    });
  });

  // The service composes the `EventCheckIn` scope; the envelope is where the
  // guard checks for it, under the resource type the handler passes. Built
  // inside a request with nothing composed, it must fail, and the failure has
  // to name `EventCheckIn` itself (#365).
  it('listCheckIns builds its envelope under the EventCheckIn scope guard (#1748)', async () => {
    const envelope = ClsServiceManager.getClsService().runWith({}, () =>
      firstValueFrom(controller.listCheckIns('event-1', 'occ-1', paginationQuery({ limit: 10 }))),
    );

    await expect(envelope).rejects.toThrow(ListScopeNotComposedError);
    await expect(envelope).rejects.toThrow(`intrinsic scope for '${ResourceType.EventCheckIn}'`);
  });

  // The hours are the code's own constants, and the attendee's own the
  // setting's default, so the description can't drift from what the service
  // refuses (#1747, #1748).
  it('checkIn documents when a date takes a check-in, by an attendee and by a host (#1748)', () => {
    const operation = Reflect.getMetadata(DECORATORS.API_OPERATION, EventCheckInController.prototype.checkIn) as {
      description: string;
    };

    expect(operation.description).toContain('selfCheckInHoursBeforeStart');
    expect(operation.description).toContain(`by default ${DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START} hours`);
    expect(operation.description).toContain(`${OPEN_WINDOW_HOURS.beforeStart} hours before`);
    expect(operation.description).toContain('RSVP');
  });

  // A client branches on the codes, so the document names each one the route
  // answers. A check-in that comes too late has its own, never the open's
  // (#1748).
  it('checkIn documents the codes it refuses with (#1748)', () => {
    const responses = Reflect.getMetadata(DECORATORS.API_RESPONSE, EventCheckInController.prototype.checkIn) as Record<
      string,
      { description: string }
    >;

    for (const code of [
      'CHECK_IN_NOT_OPEN_YET',
      'CHECK_IN_TOO_LATE',
      'OCCURRENCE_NOT_CONFIRMED',
      'OCCURRENCE_ENDED',
      'CHECK_IN_ATTENDEE_REMOVED',
      'CHECK_IN_NOT_ATTENDING',
    ]) {
      expect(responses['400'].description).toContain(code);
    }

    expect(responses['400'].description).not.toContain('OCCURRENCE_OPEN_TOO_LATE');
    // The body's own validation answers 400 too, for a bad `attendeeId`.
    expect(responses['400'].description).toContain('`attendeeId`');
    expect(responses['409'].description).toContain('CHECK_IN_ALREADY_EXISTS');
  });

  // An undo goes through the shared ended guard, so the route documents the
  // code a client meets after the night (#1747, #1748).
  it('undoCheckIn documents that an ended date refuses it with OCCURRENCE_ENDED (#1748)', () => {
    const responses = Reflect.getMetadata(
      DECORATORS.API_RESPONSE,
      EventCheckInController.prototype.undoCheckIn,
    ) as Record<string, { description: string }>;

    expect(responses['400'].description).toContain('OCCURRENCE_ENDED');
  });
});
