import { Prisma } from '@bge/database';
import { isAPIError } from 'better-auth/api';
import type { UserRemovalGateDeps } from './user-removal-gate';
import { createUserRemovalGate, REMOVE_USER_PATH, USER_REMOVAL_BLOCKED } from './user-removal-gate';

/** What a refusal carries on the wire, read off the rejected `APIError`. */
async function refusalOf(
  attempt: () => Promise<void>,
): Promise<{ code?: string; message?: string; status: number } | undefined> {
  try {
    await attempt();
  } catch (error) {
    if (!isAPIError(error)) {
      throw error;
    }

    const body = error.body as { code?: string; message?: string } | undefined;
    return { status: error.statusCode, code: body?.code, message: body?.message };
  }

  return undefined;
}

describe('createUserRemovalGate', () => {
  const REFUSAL = {
    status: 409,
    code: USER_REMOVAL_BLOCKED,
    message: 'rendered:errors.auth.user_removal_blocked',
  };

  /** The steps the gate took, in order. */
  let steps: string[];
  const removal = {
    path: REMOVE_USER_PATH,
    context: {
      internalAdapter: { deleteUserSessions: async (userId: string) => void steps.push(`sign out ${userId}`) },
    },
  };

  beforeEach(() => {
    steps = [];
  });

  const gateWith = ({ deleteFails, shared = false }: { deleteFails?: unknown; shared?: boolean } = {}) => {
    const deps: UserRemovalGateDeps = {
      deleteUser: async (userId) => {
        steps.push(`delete ${userId}`);
        if (deleteFails !== undefined) {
          throw deleteFails;
        }
      },
      hasSharedData: async (userId) => {
        steps.push(`check ${userId}`);
        return shared;
      },
      releaseStamps: async (userId) => void steps.push(`release ${userId}`),
      render: (key) => `rendered:${key}`,
    };

    return createUserRemovalGate(deps);
  };

  const prismaError = (code: string) =>
    new Prisma.PrismaClientKnownRequestError('refused', { code, clientVersion: 'test' });

  // The stamps go in a transaction of their own, committed before the delete
  // starts: together, the two would hold the events and wait for the user
  // while a chat write holds the user and waits for the event (#1655).
  it('checks for shared data, lets go of the stamps, then deletes the user (#1054, #1655)', async () => {
    await expect(refusalOf(() => gateWith().beforeUserDelete({ id: 'u1' }, removal))).resolves.toBeUndefined();

    // Signing out is left to better-auth, which does it once the row is gone.
    expect(steps).toEqual(['check u1', 'release u1', 'delete u1']);
  });

  // better-auth 1.7.28 signs the user out only after the user row is gone, so
  // the gate ends the sessions itself before it refuses (#1054).
  it('refuses removal of a user with shared data with 409 USER_REMOVAL_BLOCKED, signed out and nothing else touched (#1054)', async () => {
    const gate = gateWith({ shared: true });

    await expect(refusalOf(() => gate.beforeUserDelete({ id: 'u1' }, removal))).resolves.toEqual(REFUSAL);
    expect(steps).toEqual(['check u1', 'sign out u1']);
  });

  // Someone can share data with the user between the check and the delete.
  // Postgres refuses then, with every row still in place (#1655).
  it('answers the same refusal when Postgres refuses the delete for data shared after the check (#1655)', async () => {
    const gate = gateWith({ deleteFails: prismaError('P2003') });

    await expect(refusalOf(() => gate.beforeUserDelete({ id: 'u1' }, removal))).resolves.toEqual(REFUSAL);
    expect(steps).toEqual(['check u1', 'release u1', 'delete u1', 'sign out u1']);
  });

  it('passes on any other failure of the delete, a deadlock included, with nobody signed out (#1655)', async () => {
    const deadlock = prismaError('P2034');
    const gate = gateWith({ deleteFails: deadlock });

    await expect(gate.beforeUserDelete({ id: 'u1' }, removal)).rejects.toBe(deadlock);
    expect(steps).not.toContain('sign out u1');
  });

  // The anonymous plugin deletes through the same hook, on request and once an
  // anonymous user signs up, and a direct adapter call has no context. None is
  // refused, and none pays for the read (#1054).
  it.each([
    ['/delete-anonymous-user', { ...removal, path: '/delete-anonymous-user' }],
    ['/sign-up/email', { ...removal, path: '/sign-up/email' }],
    ['no path', { ...removal, path: undefined }],
    ['no context', null],
  ])('deletes without the check on %s (#1054, #1655)', async (_path, context) => {
    const gate = gateWith({ shared: true });

    await expect(refusalOf(() => gate.beforeUserDelete({ id: 'u1' }, context))).resolves.toBeUndefined();
    expect(steps).toEqual(['release u1', 'delete u1']);
  });

  it("passes Postgres's refusal on where the gate has none to answer with (#1655)", async () => {
    const refused = prismaError('P2003');
    const gate = gateWith({ deleteFails: refused });

    await expect(gate.beforeUserDelete({ id: 'u1' }, { ...removal, path: '/delete-anonymous-user' })).rejects.toBe(
      refused,
    );
    expect(steps).toEqual(['release u1', 'delete u1']);
  });
});
