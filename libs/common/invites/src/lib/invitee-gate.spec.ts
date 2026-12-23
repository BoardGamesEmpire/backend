import type { Prisma } from '@bge/database';
import { FriendshipStatus, InviteType, Reach } from '@bge/database';
import { createTestingModuleWithDb, schemaColumnDefaults } from '@bge/testing';
import type { GatedInviteType } from './invitee-gate';
import { gateInvitee, serverInviteePolicies } from './invitee-gate';

describe('serverInviteePolicies', () => {
  const setup = async () => (await createTestingModuleWithDb({ providers: [] })).db;

  it("answers the server's two invite policies (#725)", async () => {
    const db = await setup();
    db.systemSetting.findUnique.mockResolvedValue({
      eventInviteePolicy: Reach.Friends,
      householdInviteePolicy: Reach.FriendsOfFriends,
    } as never);

    await expect(serverInviteePolicies(db as unknown as Prisma.TransactionClient)).resolves.toEqual({
      eventInviteePolicy: Reach.Friends,
      householdInviteePolicy: Reach.FriendsOfFriends,
    });
  });

  // The gate reads through this too, so a server with no settings row is read
  // one way by the gate and by the limits a user is shown.
  it("reads no settings row as the columns' defaults (#725)", async () => {
    const db = await setup();
    db.systemSetting.findUnique.mockResolvedValue(null);
    const defaults = schemaColumnDefaults('SystemSetting');

    await expect(serverInviteePolicies(db as unknown as Prisma.TransactionClient)).resolves.toEqual({
      eventInviteePolicy: defaults.eventInviteePolicy,
      householdInviteePolicy: defaults.householdInviteePolicy,
    });
  });
});

describe('gateInvitee, for an invitee with no settings row', () => {
  /** The pairs that tell the levels of the reach ladder apart. */
  const PAIRS = [
    { friend: false, friendOfFriend: false },
    { friend: false, friendOfFriend: true },
    { friend: true, friendOfFriend: false },
  ];

  /** Whether the gate lets an invite by id through, for each pair, when the invitee's row reads as `row`. */
  const admitted = async (type: GatedInviteType, row: Record<string, unknown> | null) => {
    const answers: boolean[] = [];

    for (const { friend, friendOfFriend } of PAIRS) {
      const { db } = await createTestingModuleWithDb({ providers: [] });
      db.systemSetting.findUnique.mockResolvedValue(null);
      db.friendship.findFirst.mockResolvedValue(friend ? ({ status: FriendshipStatus.Accepted } as never) : null);
      db.user.count.mockResolvedValue(friendOfFriend ? 1 : 0);
      db.userPreferences.findFirst.mockResolvedValue(row as never);

      answers.push(
        await gateInvitee(db as unknown as Prisma.TransactionClient, type, 'inviter', {
          inviteeEmail: null,
          inviteeId: 'invitee',
        }).then(
          () => true,
          () => false,
        ),
      );
    }

    return answers;
  };

  // The gate writes the default out for a missing row, so it is held to the
  // schema's here: a missing row and a row at the defaults admit the same
  // pairs (#725).
  it.each([InviteType.Household, InviteType.Event])(
    "admits for a %s invite whom the schema's defaults admit (#725)",
    async (type) => {
      const atDefaults = await admitted(type, schemaColumnDefaults('UserPreferences'));

      await expect(admitted(type, null)).resolves.toEqual(atDefaults);
    },
  );
});
