import { Action, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY } from '@bge/permissions';
import { ListScopeNotComposedError } from '@bge/shared';
import { paginationQuery } from '@bge/testing';
import { ClsServiceManager } from 'nestjs-cls';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import type { HouseholdService } from './household.service';
import { UserHouseholdsController } from './user-households.controller';

const PAGINATION = paginationQuery({ limit: 10 });

describe('UserHouseholdsController (#485)', () => {
  let controller: UserHouseholdsController;
  let service: jest.Mocked<Pick<HouseholdService, 'getHouseholdsOfUser'>>;

  beforeEach(() => {
    service = { getHouseholdsOfUser: jest.fn().mockResolvedValue({ rows: [], total: 0 }) };
    controller = new UserHouseholdsController(service as never);
  });

  afterEach(() => jest.clearAllMocks());

  it('forwards the user id and the pagination', async () => {
    await firstValueFrom(controller.getHouseholdsOfUser('user-2', PAGINATION));

    expect(service.getHouseholdsOfUser).toHaveBeenCalledWith('user-2', PAGINATION);
  });

  it('wraps the rows in the households envelope, echoing the requested page', async () => {
    service.getHouseholdsOfUser.mockResolvedValue({ rows: [{ id: 'hh-1' }], total: 31 } as never);

    const response = await firstValueFrom(
      controller.getHouseholdsOfUser('user-2', paginationQuery({ page: 2, limit: 10 })),
    );

    expect(response).toEqual({
      households: [{ id: 'hh-1' }],
      pagination: { page: 2, limit: 10, total: 31, totalPages: 4, hasMore: true },
    });
  });

  // The envelope is where the guard checks the service composed the
  // `Household` scope. Built with nothing composed, it must fail.
  it('builds its envelope under the Household scope guard', async () => {
    await expect(
      ClsServiceManager.getClsService().runWith({}, () =>
        firstValueFrom(controller.getHouseholdsOfUser('user-2', PAGINATION)),
      ),
    ).rejects.toThrow(ListScopeNotComposedError);
  });

  // A type-level read on Household passes every signed-in user; the rows
  // are clipped by the service, so a stranger gets an empty page, not a 403.
  it('asks only for a read on Household', () => {
    const [policy] = Reflect.getMetadata(
      CHECK_POLICIES_KEY,
      UserHouseholdsController.prototype.getHouseholdsOfUser,
    ) as [(ability: AppAbility) => boolean];
    const can = jest.fn().mockReturnValue(true);

    expect(policy({ can } as unknown as AppAbility)).toBe(true);
    expect(can).toHaveBeenCalledWith(Action.read, ResourceType.Household);
  });
});
