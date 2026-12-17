import { isAPIError } from 'better-auth/api';
import type { UserRemovalGate, UserRemovalGateDeps } from './user-removal-gate';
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

  const deleteUserSessions = jest.fn<Promise<void>, [string]>();
  const removal = { path: REMOVE_USER_PATH, context: { internalAdapter: { deleteUserSessions } } };

  beforeEach(() => deleteUserSessions.mockReset().mockResolvedValue(undefined));

  const gateWith = (shared: boolean) => {
    const hasSharedData = jest.fn<Promise<boolean>, [string]>().mockResolvedValue(shared);
    const deps: UserRemovalGateDeps = { hasSharedData, render: (key) => `rendered:${key}` };

    return { gate: createUserRemovalGate(deps), hasSharedData };
  };

  // remove-user runs the user hook before deleting any of the user's rows, so
  // it is the first point that can refuse with nothing deleted (#1054).
  it('refuses removal of a user with shared data with 409 USER_REMOVAL_BLOCKED, from the user hook (#1054)', async () => {
    const { gate, hasSharedData } = gateWith(true);

    await expect(refusalOf(() => gate.beforeUserDelete({ id: 'u1' }, removal))).resolves.toEqual(REFUSAL);
    expect(hasSharedData).toHaveBeenCalledWith('u1');
  });

  // Shared data made after the user hook's check still meets a refusal before
  // the first sign-in method goes (#1054).
  it('refuses from the account hook too (#1054)', async () => {
    const { gate, hasSharedData } = gateWith(true);

    await expect(refusalOf(() => gate.beforeAccountDelete({ userId: 'u1' }, removal))).resolves.toEqual(REFUSAL);
    expect(hasSharedData).toHaveBeenCalledWith('u1');
  });

  // better-auth 1.7.28 signs the user out only after the user row is gone, so
  // the gate ends the sessions itself before it refuses (#1054).
  it.each([
    ['user', (gate: UserRemovalGate) => gate.beforeUserDelete({ id: 'u1' }, removal)],
    ['account', (gate: UserRemovalGate) => gate.beforeAccountDelete({ userId: 'u1' }, removal)],
  ])("ends the user's sessions before refusing from the %s hook (#1054)", async (_hook, attempt) => {
    const { gate } = gateWith(true);

    await expect(refusalOf(() => attempt(gate))).resolves.toEqual(REFUSAL);
    expect(deleteUserSessions).toHaveBeenCalledWith('u1');
  });

  it('lets a user with no shared data be removed, leaving the sessions to better-auth (#1054)', async () => {
    const { gate } = gateWith(false);

    await expect(refusalOf(() => gate.beforeAccountDelete({ userId: 'u1' }, removal))).resolves.toBeUndefined();
    await expect(refusalOf(() => gate.beforeUserDelete({ id: 'u1' }, removal))).resolves.toBeUndefined();
    expect(deleteUserSessions).not.toHaveBeenCalled();
  });

  // The anonymous plugin deletes through the same hooks, on request and once
  // an anonymous user signs up. Neither is refused, and neither pays for the
  // read (#1054).
  it.each([['/delete-anonymous-user'], ['/sign-up/email'], [undefined]])(
    'never refuses or reads on path %p, so anonymous cleanup is untouched (#1054)',
    async (path) => {
      const { gate, hasSharedData } = gateWith(true);

      const context = { ...removal, path };

      await expect(refusalOf(() => gate.beforeAccountDelete({ userId: 'u1' }, context))).resolves.toBeUndefined();
      await expect(refusalOf(() => gate.beforeUserDelete({ id: 'u1' }, context))).resolves.toBeUndefined();
      expect(hasSharedData).not.toHaveBeenCalled();
      expect(deleteUserSessions).not.toHaveBeenCalled();
    },
  );

  it('never refuses or reads without an endpoint context, as on a direct adapter call (#1054)', async () => {
    const { gate, hasSharedData } = gateWith(true);

    await expect(refusalOf(() => gate.beforeAccountDelete({ userId: 'u1' }, null))).resolves.toBeUndefined();
    await expect(refusalOf(() => gate.beforeUserDelete({ id: 'u1' }, null))).resolves.toBeUndefined();
    expect(hasSharedData).not.toHaveBeenCalled();
  });
});
