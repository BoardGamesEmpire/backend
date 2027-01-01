import type { Prisma, PrismaClient } from '@bge/database';
import * as z from 'zod';

/** The provider id better-auth stores a user's password under, in `accounts`. */
export const PASSWORD_PROVIDER_ID = 'credential';

/** The sign-in methods this server accepts, by its configuration. */
export interface AcceptedSignInMethods {
  /** Whether password sign-in is on (`USE_EMAIL_PASSWORD_AUTH`). */
  readonly passwordSignIn: boolean;

  /** The ids of the sign-in providers `OIDC_PROVIDERS` lists, whether or not one can be reached now. */
  readonly providerIds: readonly string[];
}

/** Matches a stored password in `accounts`, whether or not it can be used. */
export const STORED_PASSWORD = {
  providerId: PASSWORD_PROVIDER_ID,
  password: { not: null },
} as const satisfies Prisma.AccountWhereInput;

/**
 * Whether better-auth's password sign-in takes this email address. It refuses
 * one that fails this same check with `INVALID_EMAIL`, before it reads any
 * user. A sign-in provider's address is stored unchecked, so someone can be
 * registered as `akadmin@localhost`, and no password would sign them in
 * (#1020).
 */
export function passwordSignInTakes(email: string): boolean {
  return z.email().safeParse(email).success;
}

/**
 * Matches the `accounts` rows a user can sign in with on this server (#1020):
 * a password, while password sign-in is on, and a provider `OIDC_PROVIDERS`
 * lists. A row outlives the setting that made it work, so a row alone doesn't
 * mean its user can sign in.
 *
 * A password also needs an email address that password sign-in takes, which a
 * query can't tell: {@link hasWorkingSignInMethod} checks that for one user,
 * and the startup warning for the users it counts. Passkeys don't count: a
 * user can delete one with no check that another way in is left.
 */
export function workingSignInMethod({ passwordSignIn, providerIds }: AcceptedSignInMethods): Prisma.AccountWhereInput {
  const listedProvider: Prisma.AccountWhereInput = { providerId: { in: [...providerIds] } };

  return passwordSignIn ? { OR: [STORED_PASSWORD, listedProvider] } : listedProvider;
}

/**
 * Whether a user has a sign-in method that works on this server (#1020), by
 * {@link workingSignInMethod} and their email address. `exceptId` leaves one
 * method out, to ask what unlinking it would leave.
 */
export async function hasWorkingSignInMethod(
  db: Pick<PrismaClient, 'account'>,
  accepted: AcceptedSignInMethods,
  user: { readonly email: string; readonly id: string },
  exceptId?: string,
): Promise<boolean> {
  const working = workingSignInMethod({
    passwordSignIn: accepted.passwordSignIn && passwordSignInTakes(user.email),
    providerIds: accepted.providerIds,
  });
  const others: Prisma.AccountWhereInput = exceptId === undefined ? {} : { id: { not: exceptId } };

  return (await db.account.count({ where: { AND: [{ userId: user.id }, others, working] } })) > 0;
}
