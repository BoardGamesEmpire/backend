import { isAPIError } from 'better-auth/api';
import { createUnlinkGuard } from './unlink-guard';

describe('createUnlinkGuard (#1020)', () => {
  const METHOD = { id: 'method-1', userId: 'user-1' };

  const guardAnswering = (unlinked: boolean) => {
    const unlinkUnlessLast = jest.fn(async () => unlinked);

    return { guard: createUnlinkGuard({ unlinkUnlessLast, render: (key) => `rendered:${key}` }), unlinkUnlessLast };
  };

  it('unlinks the method itself on /unlink-account', async () => {
    const { guard, unlinkUnlessLast } = guardAnswering(true);

    await expect(guard.beforeAccountDelete(METHOD, { path: '/unlink-account' })).resolves.toBeUndefined();

    expect(unlinkUnlessLast).toHaveBeenCalledWith(METHOD);
  });

  it("refuses the last working method with 400 and better-auth's code", async () => {
    const { guard } = guardAnswering(false);

    const error: unknown = await guard.beforeAccountDelete(METHOD, { path: '/unlink-account' }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    if (!isAPIError(error)) {
      throw new Error('expected an APIError');
    }

    expect(error.statusCode).toBe(400);
    expect(error.body).toEqual({
      code: 'FAILED_TO_UNLINK_LAST_ACCOUNT',
      message: 'rendered:errors.auth.unlink_leaves_no_sign_in_method',
    });
  });

  // Removing a user deletes their sign-in methods too, the last one included.
  it.each([{ path: '/admin/remove-user' }, null])('leaves any other delete alone: %j', async (context) => {
    const { guard, unlinkUnlessLast } = guardAnswering(false);

    await expect(guard.beforeAccountDelete(METHOD, context)).resolves.toBeUndefined();

    expect(unlinkUnlessLast).not.toHaveBeenCalled();
  });
});
