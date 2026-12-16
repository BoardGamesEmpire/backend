import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import { createTestingModuleWithDb, makeEventOccurrence } from '@bge/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DECORATORS } from '@nestjs/swagger';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import {
  EVENT_LIVE_STATUS_DESCRIPTION,
  OCCURRENCE_LIVE_DESCRIPTION,
  OCCURRENCE_POLICY_DESCRIPTION,
} from '../constants/occurrence-descriptions.constant';
import { OccurrenceLiveState } from '../live-state';
import type { OccurrenceDetail } from '../occurrence-detail';
import { OccurrenceLiveController } from './occurrence-live.controller';
import { OccurrenceLiveService } from './occurrence-live.service';

/** A date as the routes serve it, live, with its policy, votes and games (#1747). */
const served: OccurrenceDetail = {
  ...makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', openedAt: new Date() }),
  endsAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
  liveState: OccurrenceLiveState.Live,
  policy: null,
  availabilityVotes: [],
  games: [],
};

describe('OccurrenceLiveController (#1747)', () => {
  let controller: OccurrenceLiveController;
  let service: jest.Mocked<Pick<OccurrenceLiveService, 'openOccurrence' | 'endOccurrence' | 'reopenOccurrence'>>;

  beforeEach(async () => {
    service = {
      openOccurrence: jest.fn().mockResolvedValue(served),
      endOccurrence: jest.fn().mockResolvedValue(served),
      reopenOccurrence: jest.fn().mockResolvedValue(served),
    };

    const { module } = await createTestingModuleWithDb({
      controllers: [OccurrenceLiveController],
      providers: [
        { provide: OccurrenceLiveService, useValue: service },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
      overrideGuards: [PoliciesGuard],
    });

    controller = module.get(OccurrenceLiveController);
  });

  afterEach(() => jest.clearAllMocks());

  const routes = [
    { route: 'open', column: 'openedAt', method: 'openOccurrence', message: 'success.occurrence.opened' },
    { route: 'end', column: 'endedAt', method: 'endOccurrence', message: 'success.occurrence.ended' },
    { route: 'reopen', column: 'reopenedAt', method: 'reopenOccurrence', message: 'success.occurrence.reopened' },
  ] as const;

  // Each route checks the column it writes. The open permission lists all
  // three, and no edit or status permission lists any, so an event moderator's
  // grants pass none of these checks (#979, #1747).
  it.each(routes)("$route asks for update on the date's $column column (#1747)", ({ route, column }) => {
    const handlers = Reflect.getMetadata(CHECK_POLICIES_KEY, OccurrenceLiveController.prototype[route]) as Array<
      (ability: AppAbility) => boolean
    >;
    const can = jest.fn().mockReturnValue(true);

    expect(handlers).toHaveLength(1);
    handlers[0]({ can } as unknown as AppAbility);

    expect(can.mock.calls).toEqual([[Action.update, ResourceType.EventOccurrence, column]]);
  });

  it.each(routes)(
    '$route answers with the date from $method and a message (#1747)',
    async ({ route, method, message }) => {
      const answer = await firstValueFrom(controller[route]('event-1', 'occ-1'));

      expect(service[method]).toHaveBeenCalledWith('event-1', 'occ-1');
      expect(answer).toEqual({ message: t(message), occurrence: served });
    },
  );

  // The routes serve a date, not its event, so they say what the date's live
  // fields and policy mean, as every occurrence route does, and leave the
  // event's status out (#1211, #1747).
  it.each(routes)('$route documents liveState, endsAt and policy (#1747)', ({ route }) => {
    const operation = Reflect.getMetadata(DECORATORS.API_OPERATION, OccurrenceLiveController.prototype[route]) as {
      description: string;
    };

    expect(operation.description).toContain(OCCURRENCE_LIVE_DESCRIPTION);
    expect(operation.description).toContain(OCCURRENCE_POLICY_DESCRIPTION);
    expect(operation.description).not.toContain(EVENT_LIVE_STATUS_DESCRIPTION);
  });
});
