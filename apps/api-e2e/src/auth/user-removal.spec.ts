import { USER_REMOVAL_BLOCKERS, USER_STAMPS } from '@bge/auth';
import { GameAdditionMode, QuotaScope, ResourceType } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors, prepareSignup, SIGN_UP_EMAIL_PATH } from '@bge/testing-e2e';
import request from 'supertest';
import { arrangeListEntry } from '../event/event-fixtures';
import { inviteAndAccept } from '../event/event-join';
import { createEventClient, EVENTS_PATH } from '../event/event-request';
import { createEnvelope } from '../household/household-wire';
import { accountRemover, fire } from '../support/account-deletion-race';
import { mintApiKey } from '../support/api-key';
import { postToAuth, signInAgain } from '../support/auth-routes';
import { requireBaseUrl } from '../support/e2e-env';
import { expectLockWaiter, withBarrier } from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

const REMOVE_USER_PATH = '/api/auth/admin/remove-user';
const DELETE_ANONYMOUS_USER_PATH = '/api/auth/delete-anonymous-user';
const SIGN_IN_EMAIL_PATH = '/api/auth/sign-in/email';
const GET_SESSION_PATH = '/api/auth/get-session';
const HOUSEHOLDS_PATH = '/api/households';

/**
 * Removing a user removes them completely or changes nothing (#1054).
 *
 * better-auth deletes a user's sign-in methods (its account rows), then the
 * user row, with no transaction around them. BGE's hook gets there first and
 * deletes the user row itself: the sign-in methods and the user's private rows
 * go with it by foreign key, in one statement (#1655). The same hook serves
 * the anonymous plugin, which removes an anonymous user on request and once
 * they sign up. Each
 * removal is sent as the Owner, signed in again: on the signup session every
 * better-auth admin route refuses for its own reasons (see `signInAgain`).
 */
describe('removing a user', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const { createdEventId } = createEventClient(baseUrl);

  const ownerHeaders = async (): Promise<{ readonly Authorization: string }> =>
    signInAgain(baseUrl, await actors.owner());

  const createHousehold = async (founder: SessionActor): Promise<string> =>
    createEnvelope(
      await request(baseUrl).post(HOUSEHOLDS_PATH).set(founder.headers).send({ name: 'Shared household' }).expect(201),
      'POST /api/households',
    ).household.id;

  const signInWithPassword = (actor: SessionActor) =>
    postToAuth(baseUrl, SIGN_IN_EMAIL_PATH).send({ email: actor.user.email, password: actor.password });

  it('removes a provisioned user completely (#1054)', async () => {
    const headers = await ownerHeaders();
    const target = await actors.user();
    const userId = target.user.id;
    // Provisioning already gave the user a wishlist (#1241); a custom list
    // needs a name, so both kinds are there to be removed with them.
    await db.client.list.create({ data: { userId, name: 'Weekend picks' } });
    expect(await db.client.list.count({ where: { userId } })).toBe(2);
    await mintApiKey(baseUrl, db.client, target);

    const response = await postToAuth(baseUrl, REMOVE_USER_PATH).set(headers).send({ userId });

    expect(response.status).toBe(200);
    await expect(
      Promise.all([
        db.client.user.count({ where: { id: userId } }),
        db.client.userPreferences.count({ where: { userId } }),
        db.client.userProfile.count({ where: { userId } }),
        db.client.userRole.count({ where: { userId } }),
        db.client.account.count({ where: { userId } }),
        db.client.list.count({ where: { userId } }),
        db.client.apikey.count({ where: { referenceId: userId } }),
      ]),
    ).resolves.toEqual([0, 0, 0, 0, 0, 0, 0]);

    const signIn = await signInWithPassword(target);
    expect(signIn.status).toBe(401);
  });

  // A quota names its user with no foreign key, so the removal deletes it
  // itself (#1919).
  it("removes the user's quotas with them, and leaves another user's and the default (#1919)", async () => {
    const remove = await accountRemover(baseUrl, actors);
    const [target, other] = [await actors.user(), await actors.user()];
    const quota = (scopeId: string) => ({ scope: QuotaScope.User, scopeId, resource: 'storage_bytes', limit: 5n });
    await db.client.quota.createMany({ data: [target.user.id, other.user.id, '*'].map(quota) });

    expect((await remove(target.user.id)).status).toBe(200);

    const left = await db.client.quota.findMany({ where: { scope: QuotaScope.User }, select: { scopeId: true } });
    expect(left.map(({ scopeId }) => scopeId).sort()).toEqual(['*', other.user.id].sort());
  });

  // Removing a user who shares data isn't supported yet (#1277), so the route
  // refuses before any sign-in method goes. It has signed the user out by then.
  it("refuses to remove a household's founder, and changes nothing but their sessions (#1054)", async () => {
    const headers = await ownerHeaders();
    const target = await actors.user();
    const userId = target.user.id;
    const householdId = await createHousehold(target);

    const response = await postToAuth(baseUrl, REMOVE_USER_PATH).set(headers).send({ userId });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'USER_REMOVAL_BLOCKED' });
    await expect(
      Promise.all([
        db.client.user.count({ where: { id: userId } }),
        db.client.account.count({ where: { userId } }),
        db.client.household.count({ where: { id: householdId } }),
      ]),
    ).resolves.toEqual([1, 1, 1]);

    const oldSession = await request(baseUrl).get(GET_SESSION_PATH).set(target.headers);
    expect(oldSession.status).toBe(200);
    expect(oldSession.body).toBeNull();

    const signIn = await signInWithPassword(target);
    expect(signIn.status).toBe(200);
  });

  // Postgres refuses the delete for any row that names the user, deleted or
  // not, so the check ignores soft-delete flags (#1054).
  it('still refuses after the household is deleted, because its row remains (#1054)', async () => {
    const headers = await ownerHeaders();
    const target = await actors.user();
    const householdId = await createHousehold(target);
    await request(baseUrl).delete(`${HOUSEHOLDS_PATH}/${householdId}`).set(target.headers).expect(200);

    const response = await postToAuth(baseUrl, REMOVE_USER_PATH).set(headers).send({ userId: target.user.id });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'USER_REMOVAL_BLOCKED' });
  });

  // A grant the user made to themselves cascades with them on `user_id`, but
  // the older `granted_by_id` key's RESTRICT check runs before that cascade,
  // so Postgres refuses the delete (#1054).
  it('refuses to remove a user who granted a permission to themselves, as Postgres does (#1054)', async () => {
    const headers = await ownerHeaders();
    const target = await actors.user();
    const userId = target.user.id;
    const permission = await db.client.permission.findFirstOrThrow({ select: { id: true } });
    await db.client.userPermission.create({
      data: {
        userId,
        grantedById: userId,
        permissionId: permission.id,
        resourceType: ResourceType.Household,
        resourceId: 'self-granted',
      },
    });

    const response = await postToAuth(baseUrl, REMOVE_USER_PATH).set(headers).send({ userId });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'USER_REMOVAL_BLOCKED' });
    await expect(
      Promise.all([db.client.user.count({ where: { id: userId } }), db.client.account.count({ where: { userId } })]),
    ).resolves.toEqual([1, 1]);
  });

  // The user's game collection goes with them, and the games they offered on
  // another user's event with it. A scheduled or nominated game still names
  // its offer, so Postgres refuses there, a step past the user row: the user
  // shares that game with the event, and the removal is refused (#1054).
  it.each([
    [
      'scheduled',
      async (eventId: string, entry: { platformGameId: string; suppliedById: string }) => {
        await db.client.eventGame.create({
          data: { eventId, platformGameId: entry.platformGameId, suppliedById: entry.suppliedById },
        });
      },
    ],
    [
      'nominated',
      async (eventId: string, entry: { platformGameId: string; suppliedById: string }, host: SessionActor) => {
        await request(baseUrl)
          .post(`${EVENTS_PATH}/${eventId}/nominations`)
          .set(host.headers)
          .send({ platformGameId: entry.platformGameId, suppliedFromId: entry.suppliedById })
          .expect(201);
      },
    ],
  ])("refuses to remove a user whose game is %s on another user's event (#1054)", async (_, offer) => {
    const headers = await ownerHeaders();
    const host = await actors.user();
    const target = await actors.user();
    const userId = target.user.id;
    const eventId = await createdEventId(host, { policy: { gameAdditionMode: GameAdditionMode.RequiresVote } });
    // Accepting the host's invite seats them Attending (#742).
    await inviteAndAccept(baseUrl, host, target, eventId);
    await offer(eventId, await arrangeListEntry(db.client, eventId, userId), host);

    const response = await postToAuth(baseUrl, REMOVE_USER_PATH).set(headers).send({ userId });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'USER_REMOVAL_BLOCKED' });
    await expect(
      Promise.all([db.client.user.count({ where: { id: userId } }), db.client.account.count({ where: { userId } })]),
    ).resolves.toEqual([1, 1]);
  });

  // A required relation added later with no delete rule, to User or to a
  // table that cascades from it, would refuse the user row's delete with
  // nothing listed to explain it. This fails first: the new key must cascade,
  // or join the list (#1054).
  it("lists exactly the foreign keys that refuse a user's delete, directly or past a cascade (#1054)", async () => {
    // `doomed` is every table a user's delete reaches: users, and each table
    // that cascades from one already in it. Bound to `db.schema`, not
    // `current_schema()`: raw SQL runs against the connection default, which
    // is not the schema under the `?schema=` escape hatch.
    const rows = await db.client.$queryRaw<{ column: string; table: string }[]>`
      WITH RECURSIVE doomed(oid) AS (
        SELECT users.oid
        FROM pg_class users
        JOIN pg_namespace users_schema ON users_schema.oid = users.relnamespace
        WHERE users.relname = 'users' AND users_schema.nspname = ${db.schema}
        UNION
        SELECT fk.conrelid
        FROM pg_constraint fk
        JOIN doomed ON fk.confrelid = doomed.oid
        WHERE fk.contype = 'f' AND fk.confdeltype = 'c'
      )
      SELECT DISTINCT referencing.relname::text AS "table", attribute.attname::text AS "column"
      FROM pg_constraint fk
      JOIN pg_class referencing ON referencing.oid = fk.conrelid
      JOIN pg_attribute attribute ON attribute.attrelid = fk.conrelid AND attribute.attnum = ANY (fk.conkey)
      WHERE fk.contype = 'f'
        AND fk.confdeltype IN ('r', 'a')
        AND fk.confrelid IN (SELECT oid FROM doomed)
    `;

    expect(rows.map(({ table, column }) => `${table}.${column}`).sort()).toEqual(
      USER_REMOVAL_BLOCKERS.map(({ table, column }) => `${table}.${column}`).sort(),
    );
  });

  // `releaseUserStamps` lets go of these before the deletion starts. One it
  // missed would be cleared by the foreign key instead, after the user's row is
  // locked, and could deadlock with a write to that event (#1655).
  it('clears exactly the event and date columns a deletion sets to null (#1655)', async () => {
    const rows = await db.client.$queryRaw<{ column: string; table: string }[]>`
      SELECT referencing.relname::text AS "table", attribute.attname::text AS "column"
      FROM pg_constraint fk
      JOIN pg_class referencing ON referencing.oid = fk.conrelid
      JOIN pg_namespace referencing_schema ON referencing_schema.oid = referencing.relnamespace
      JOIN pg_class referenced ON referenced.oid = fk.confrelid
      JOIN pg_attribute attribute ON attribute.attrelid = fk.conrelid AND attribute.attnum = ANY (fk.conkey)
      WHERE fk.contype = 'f'
        AND fk.confdeltype = 'n'
        AND referencing_schema.nspname = ${db.schema}
        AND referencing.relname IN ('events', 'event_occurrences')
        AND referenced.relname = 'users'
    `;

    expect(rows.map(({ table, column }) => `${table}.${column}`).sort()).toEqual(
      Object.entries(USER_STAMPS)
        .flatMap(([table, columns]) => columns.map((column) => `${table}.${column}`))
        .sort(),
    );
  });

  // The removal passes its check, then waits to clear the user from an event
  // they cancelled, and by the time it goes on the user has a household.
  // Postgres refuses the row, and nothing of the user's is gone (#1655).
  it('refuses with nothing removed when the user shares data after the check (#1655)', async () => {
    const remove = await accountRemover(baseUrl, actors);
    const [host, target] = [await actors.user(), await actors.user()];
    const userId = target.user.id;
    const eventId = await createdEventId(host);
    await db.client.event.update({ where: { id: eventId }, data: { cancelledById: userId } });
    await db.client.quota.create({
      data: { scope: QuotaScope.User, scopeId: userId, resource: 'storage_bytes', limit: 5n },
    });

    const response = await withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query('SELECT id FROM events WHERE id = $1 FOR UPDATE', [eventId]);
      const removal = fire(() => remove(userId));
      await expectLockWaiter(barrier, {
        heldBy: holder.pid,
        description: 'the removal, at the event the user cancelled',
        exclude: [barrier.waiter.pid, barrier.observer.pid],
        settledEarly: removal.settledEarly,
        timeoutMs: 20_000,
      });
      await db.client.household.create({ data: { name: 'Made in time', createdById: userId } });
      await holder.commit();

      return removal.settled;
    });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'USER_REMOVAL_BLOCKED' });
    await expect(
      Promise.all([
        db.client.user.count({ where: { id: userId } }),
        db.client.account.count({ where: { userId } }),
        db.client.quota.count({ where: { scopeId: userId } }),
      ]),
    ).resolves.toEqual([1, 1, 1]);

    const oldSession = await request(baseUrl).get(GET_SESSION_PATH).set(target.headers);
    expect(oldSession.body).toBeNull();
    expect((await signInWithPassword(target)).status).toBe(200);
  });

  // Prisma ends a transaction after five seconds unless told otherwise, the
  // time it waits for a lock included. A removal has no reason to give up
  // sooner than the write it waits for.
  it.each([
    ['an event they cancelled', '#1655', 'SELECT id FROM events WHERE cancelled_by_id = $1 FOR UPDATE'],
    ['their user row', '#1919', 'SELECT id FROM users WHERE id = $1 FOR KEY SHARE'],
  ])('waits out a write that holds %s for longer than Prisma allows by default (%s)', async (_held, _issue, lock) => {
    const remove = await accountRemover(baseUrl, actors);
    const [host, target] = [await actors.user(), await actors.user()];
    const userId = target.user.id;
    const eventId = await createdEventId(host);
    await db.client.event.update({ where: { id: eventId }, data: { cancelledById: userId } });

    const response = await withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query(lock, [userId]);
      const removal = fire(() => remove(userId));
      await expectLockWaiter(barrier, {
        heldBy: holder.pid,
        description: 'the removal',
        exclude: [barrier.waiter.pid, barrier.observer.pid],
        settledEarly: removal.settledEarly,
        timeoutMs: 20_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      await holder.commit();

      return removal.settled;
    });

    expect(response.status).toBe(200);
    await expect(db.client.user.count({ where: { id: userId } })).resolves.toBe(0);
  });

  it('deletes an anonymous user through /delete-anonymous-user (#1054)', async () => {
    const anonymousUser = await actors.anonymous();

    const response = await postToAuth(baseUrl, DELETE_ANONYMOUS_USER_PATH).set(anonymousUser.headers).send({});

    expect(response.status).toBe(200);
    await expect(db.client.user.count({ where: { id: anonymousUser.user.id } })).resolves.toBe(0);
  });

  it('removes the anonymous user once they sign up (#1054)', async () => {
    const anonymousUser = await actors.anonymous();
    const { body, email } = prepareSignup();

    const response = await postToAuth(baseUrl, SIGN_UP_EMAIL_PATH).set(anonymousUser.headers).send(body);

    expect(response.status).toBe(200);
    await expect(db.client.user.count({ where: { id: anonymousUser.user.id } })).resolves.toBe(0);
    await expect(db.client.user.count({ where: { email } })).resolves.toBe(1);
  });
});
