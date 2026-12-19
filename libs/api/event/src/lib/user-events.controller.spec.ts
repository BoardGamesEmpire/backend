import { Action, EventStatus, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import { ListScopeNotComposedError } from '@bge/shared';
import { makeEvent, paginationQuery } from '@bge/testing';
import { DECORATORS } from '@nestjs/swagger';
import { ClsServiceManager } from 'nestjs-cls';
import { firstValueFrom } from 'rxjs';
import type { EventService } from './event.service';
import {
  EVENT_LIVE_STATUS_DESCRIPTION,
  LIST_ROW_PARTS_DESCRIPTION,
  OCCURRENCE_LIVE_DESCRIPTION,
} from './occurrence/constants/occurrence-descriptions.constant';
import { UserEventsController } from './user-events.controller';

describe('UserEventsController (#485)', () => {
  let service: jest.Mocked<Pick<EventService, 'getUserEvents'>>;
  let controller: UserEventsController;

  beforeEach(() => {
    service = { getUserEvents: jest.fn() };
    controller = new UserEventsController(service as unknown as EventService);
  });

  // No liveness guard: an unknown user gets an empty page, not a 404, so the
  // route says nothing about whether a user exists.
  it('runs PoliciesGuard alone', () => {
    expect(Reflect.getMetadata('__guards__', UserEventsController)).toEqual([PoliciesGuard]);
  });

  it('asks only for a read on Event', () => {
    const [policy] = Reflect.getMetadata(CHECK_POLICIES_KEY, UserEventsController.prototype.getUserEvents) as [
      (ability: AppAbility) => boolean,
    ];
    const can = jest.fn().mockReturnValue(true);

    expect(policy({ can } as unknown as AppAbility)).toBe(true);
    expect(can).toHaveBeenCalledWith(Action.read, ResourceType.Event);
  });

  it('delegates to the service and wraps the rows in the paginated envelope', async () => {
    const row = {
      ...makeEvent({ id: 'event-1' }),
      status: EventStatus.Scheduled,
      attendance: null,
      occurrences: [],
      policy: null,
    };
    service.getUserEvents.mockResolvedValue({ rows: [row], total: 1 });
    const query = paginationQuery({ limit: 10 });

    const result = await firstValueFrom(controller.getUserEvents('user-2', query));

    expect(service.getUserEvents).toHaveBeenCalledWith('user-2', query);
    expect(result).toEqual({
      events: [row],
      pagination: { page: 1, limit: 10, total: 1, totalPages: 1, hasMore: false },
    });
  });

  it('documents the row parts, liveState and endsAt', () => {
    const operation = Reflect.getMetadata(DECORATORS.API_OPERATION, UserEventsController.prototype.getUserEvents) as {
      description: string;
    };

    expect(operation.description).toContain(LIST_ROW_PARTS_DESCRIPTION);
    expect(operation.description).toContain(OCCURRENCE_LIVE_DESCRIPTION);
    expect(operation.description).toContain(EVENT_LIVE_STATUS_DESCRIPTION);
  });

  it('builds its envelope under the Event scope guard', async () => {
    service.getUserEvents.mockResolvedValue({ rows: [], total: 0 });

    const envelope = ClsServiceManager.getClsService().runWith({}, () =>
      firstValueFrom(controller.getUserEvents('user-2', paginationQuery({ limit: 10 }))),
    );

    await expect(envelope).rejects.toThrow(ListScopeNotComposedError);
  });
});
