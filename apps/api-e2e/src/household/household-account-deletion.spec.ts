import { Reach } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { arrangeCollectionEntry } from '../game-collection/game-collection-fixtures';
import { accountRemover, raceAccountDeletion } from '../support/account-deletion-race';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { inviteEnvelope } from './household-invite-wire';

/**
 * A household write beside the deletion of the account it names (#1655). The
 * deletion locks the user's row and reaches their invites later. A write that
 * held one of those invites, then inserted a row naming the user, would wait on
 * the user's row while the deletion waits on the invite.
 */
describe("a household write beside an account's deletion (#1655)", () => {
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

  /** A household, someone it invited, and a collection entry of theirs, which the deletion reaches before their invites. */
  const arrange = async () => {
    const remove = await accountRemover(baseUrl, actors);
    const [owner, invitee] = [await actors.user(), await actors.user()];
    const { household } = await actors.householdWithMembers({ owner });
    const invite = () =>
      request(baseUrl)
        .post(`/api/households/${household.id}/invites`)
        .set(owner.headers)
        .send({ inviteeId: invitee.user.id });
    const { invite: sent } = inviteEnvelope(await invite().expect(201), 'POST /api/households/:id/invites');
    const entryId = await arrangeCollectionEntry(db.client, invitee.user.id, Reach.Private);

    return {
      household,
      invite,
      invitee,
      inviteId: sent.id,
      owner,
      race: (write: () => request.Test) =>
        raceAccountDeletion({
          hold: (holder) => holder.query('SELECT id FROM game_collections WHERE id = $1 FOR SHARE', [entryId]),
          remove: () => remove(invitee.user.id),
          write,
        }),
    };
  };

  /** The user and their sign-in methods are gone, and the household has only its owner. */
  const expectRemoved = async (householdId: string, userId: string) =>
    expect(
      await Promise.all([
        db.client.user.count({ where: { id: userId } }),
        db.client.account.count({ where: { userId } }),
        db.client.householdMember.count({ where: { householdId } }),
      ]),
    ).toEqual([0, 0, 1]);

  it('they accept an invite: 404, and nobody joins', async () => {
    const { household, invitee, inviteId, race } = await arrange();

    const { removal, written } = await race(() =>
      request(baseUrl).post(`/api/invites/${inviteId}/accept`).set(invitee.headers),
    );

    expect([removal.status, written.status]).toEqual([200, 404]);
    await expectRemoved(household.id, invitee.user.id);
  });

  it('the household bans them while their invite is open: 404, and no ban is kept', async () => {
    const { household, invitee, owner, race } = await arrange();

    const { removal, written } = await race(() =>
      request(baseUrl)
        .post(`/api/households/${household.id}/bans`)
        .set(owner.headers)
        .send({ userId: invitee.user.id }),
    );

    expect([removal.status, written.status]).toEqual([200, 404]);
    await expectRemoved(household.id, invitee.user.id);
    expect(await db.client.householdBan.count({ where: { householdId: household.id } })).toBe(0);
  });

  // The create stamps the old invite Expired before it inserts the new one.
  it('the household invites them again after their invite ran out: 404, and no invite is added', async () => {
    const { household, invite, invitee, inviteId, race } = await arrange();
    await db.client.invite.update({ where: { id: inviteId }, data: { expiresAt: new Date(Date.now() - 1000) } });

    const { removal, written } = await race(invite);

    expect([removal.status, written.status]).toEqual([200, 404]);
    await expectRemoved(household.id, invitee.user.id);
    expect(await db.client.invite.count({ where: { householdId: household.id } })).toBe(1);
  });
});
