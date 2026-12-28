import { z } from 'zod';
import type { HttpResponseLike, RequestDescription } from '../support/wire';
import { envelopeFailure, isRecord } from '../support/wire';

/**
 * Fail-loud parsers for `GET /api/users/search` and the profile and settings
 * routes, on the pattern `household/household-wire.ts` sets.
 */

export interface SearchedUserWire {
  readonly id: string;
  readonly username: string;
}

export interface UserSearchPageWire {
  readonly total: number;
  readonly users: readonly SearchedUserWire[];
}

const fail = envelopeFailure('apps/api-e2e/src/user/user-wire.ts');

/** `{ users: [...], pagination: { total, ... } }`. */
export function userSearchPage(response: HttpResponseLike, request: RequestDescription): UserSearchPageWire {
  if (!isRecord(response.body)) {
    return fail('the body is not an object', request, response);
  }

  const { users, pagination } = response.body;
  if (!Array.isArray(users)) {
    return fail("it carried no 'users' array", request, response);
  }

  if (!isRecord(pagination) || typeof pagination['total'] !== 'number') {
    return fail("it carried no 'pagination' object with a numeric 'total'", request, response);
  }

  const rows: SearchedUserWire[] = [];
  for (const entry of users) {
    if (!isRecord(entry) || typeof entry['id'] !== 'string' || typeof entry['username'] !== 'string') {
      return fail("one of its users is not an object with a string 'id' and 'username'", request, response);
    }

    rows.push(entry as unknown as SearchedUserWire);
  }

  return { users: rows, total: pagination['total'] };
}

/** A profile as the caller is served it. The tests check the keys beyond the identity themselves. */
export interface UserProfileWire extends Readonly<Record<string, unknown>> {
  readonly userId: string;
  readonly username: string;
}

/** `{ profile: { userId, username, ... } }`, from the profile routes (#819). */
export function userProfile(response: HttpResponseLike, request: RequestDescription): UserProfileWire {
  if (!isRecord(response.body)) {
    return fail('the body is not an object', request, response);
  }

  const { profile } = response.body;
  if (!isRecord(profile) || typeof profile['userId'] !== 'string' || typeof profile['username'] !== 'string') {
    return fail("it carried no 'profile' object with a string 'userId' and 'username'", request, response);
  }

  return profile as UserProfileWire;
}

/**
 * A profile closed to the caller (#1909): whose it is, and nothing more. Strict,
 * so a field of the open profile on the wire fails the parse.
 */
export const closedProfileWireSchema = z
  .object({ closed: z.literal(true), userId: z.string().min(1), username: z.string().min(1) })
  .strict();

export type ClosedProfileWire = z.infer<typeof closedProfileWireSchema>;

const closedProfileEnvelopeSchema = z.object({ profile: closedProfileWireSchema });

/** `GET /api/users/:id/profile` of a closed profile: `{ profile: { closed: true, userId, username } }` (#1909). */
export function closedProfile(response: HttpResponseLike, request: RequestDescription): ClosedProfileWire {
  const parsed = closedProfileEnvelopeSchema.safeParse(response.body);
  if (!parsed.success) {
    return fail(
      `its 'profile' is not exactly 'closed: true', 'userId' and 'username' (${parsed.error.message})`,
      request,
      response,
    );
  }

  return parsed.data.profile;
}

/** The keys `settings` carries, each one a setting that does something (#725). */
const SETTING_KEYS = [
  'accentColor',
  'allowEventInvitesFrom',
  'allowFriendRequests',
  'allowHouseholdInvitesFrom',
  'language',
  'shareTyping',
  'showCollectionToFriends',
  'theme',
];

const LIMIT_KEYS = ['eventInviteePolicy', 'householdInviteePolicy'];

export interface UserSettingsWire {
  readonly limits: Readonly<Record<string, unknown>>;
  readonly settings: Readonly<Record<string, unknown>>;
}

/** Whether the object has exactly these keys: one missing or one extra is a changed wire shape. */
function hasExactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).sort().join() === [...keys].sort().join();
}

/** `{ limits: { ... }, settings: { ... } }`, from `/api/users/me/settings` (#725), and no key besides. */
export function userSettings(response: HttpResponseLike, request: RequestDescription): UserSettingsWire {
  const { body } = response;
  if (!hasExactly(body, ['limits', 'settings'])) {
    return fail("the body is not exactly 'limits' and 'settings'", request, response);
  }

  const { limits, settings } = body;
  if (!hasExactly(limits, LIMIT_KEYS)) {
    return fail(`'limits' is not exactly ${LIMIT_KEYS.join(', ')}`, request, response);
  }

  if (!hasExactly(settings, SETTING_KEYS)) {
    return fail(`'settings' is not exactly ${SETTING_KEYS.join(', ')}`, request, response);
  }

  return { limits, settings };
}
