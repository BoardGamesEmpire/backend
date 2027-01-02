import type { Action, DatabaseService, User } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { AbilityFactory, AbilityService, PermissionsService } from '@bge/permissions';
import type { TestDatabase } from '../support/test-db';

/**
 * Asks the seeded permissions what a route will ask them, for the records that
 * have no routes yet: plays (#478) and the notes on them (#2123).
 *
 * Ask each question twice: as the clause of a query, which is how a route lists
 * records and binds a write, and of the loaded row, which is how one checks a
 * record it already holds. The two evaluate the same conditions through
 * different code.
 *
 * Use a clause as the whole `where`. Nested in an `AND` beside an id, a
 * deny-all is dropped by the test client, which lacks `DatabaseService`'s
 * extension, and every record would match.
 */

export type Person = { user: User };

/** One right, by the letter a table uses for it. An update names its field, as a route has to. */
export interface Right {
  readonly action: Action;
  readonly field?: string;
  readonly letter: string;
}

/** What the conditions on a play read, up to the players' own friendships. */
export const CHECKED_ON_A_PLAY = {
  editors: true,
  household: true,
  players: { include: { user: { include: { friendshipsRequested: true, friendshipsReceived: true } } } },
  sittings: { include: { occurrence: true } },
  currentSitting: { include: { occurrence: { include: { event: true } } } },
} as const;

/**
 * The graph read the server makes, uncached. No request is running, so what the
 * service reads from one is never reached.
 */
export function abilityServiceOn(db: TestDatabase): AbilityService {
  return new AbilityService(
    {} as never,
    {} as never,
    new PermissionsService(db.client as unknown as DatabaseService, {} as never, {} as never),
    new AbilityFactory(),
  );
}

export async function freshAbilityOf(abilities: AbilityService, { user }: Person): Promise<AppAbility> {
  const ability = (await abilities.loadFreshUserAbilities([user.id])).get(user.id);
  if (!ability) {
    throw new Error(`No ability for user ${user.id}`);
  }

  return ability;
}

/** The letters of the `rights` held, or `–` for none. One that the query and the row disagree about says so. */
export async function lettersHeld(
  rights: readonly Right[],
  ask: (right: Right) => Promise<{ inQuery: boolean; onRow: boolean }>,
): Promise<string> {
  const held: string[] = [];

  for (const right of rights) {
    const { inQuery, onRow } = await ask(right);

    if (inQuery || onRow) {
      held.push(inQuery === onRow ? right.letter : `${right.letter} (${inQuery ? 'query' : 'row'} only)`);
    }
  }

  return held.join(' ') || '–';
}
