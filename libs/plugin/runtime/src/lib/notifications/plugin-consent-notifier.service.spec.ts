import { NotificationType, SystemRole } from '@bge/database';
import type { NotificationsService, PluginConsentRefPayload } from '@bge/notifications-service';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { Logger } from '@nestjs/common';
import type { UnitsOwingNotice, UnitsSettledNotice } from './plugin-consent-notifier.service';
import { CONSENT_NOTIFICATION_CHUNK, PluginConsentNotifier } from './plugin-consent-notifier.service';

const ref: PluginConsentRefPayload = { pluginName: 'Sample Plugin', pluginSlug: 'sample', version: '2.0.0' };

const NOTHING_OWED: UnitsOwingNotice = { household: [], user: [] };
const NOTHING_SETTLED: UnitsSettledNotice = { householdIds: [], userIds: [] };

/** One household owner or household admin row, as the member read selects it. */
interface MemberRow {
  readonly household: { readonly name: string };
  readonly householdId: string;
  readonly userId: string;
}

const member = (userId: string, householdId: string, householdName = `Household ${householdId}`): MemberRow => ({
  userId,
  householdId,
  household: { name: householdName },
});

describe('PluginConsentNotifier (#1645)', () => {
  let db: MockDatabaseService;
  let createMany: jest.Mock;
  let notifier: PluginConsentNotifier;
  let members: MemberRow[];

  beforeEach(() => {
    db = createMockDatabaseService();
    members = [];

    // Answers like the database would: the owner and admin rows of the households the read names.
    db.householdMember.findMany.mockImplementation(((args: { where: { householdId: { in: string[] } } }) =>
      Promise.resolve(members.filter((row) => args.where.householdId.in.includes(row.householdId)))) as never);

    createMany = jest.fn().mockResolvedValue(undefined);
    notifier = new PluginConsentNotifier(db as never, { createMany } as unknown as NotificationsService);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  /** Every row written, in write order. */
  const rowsWritten = (): unknown[] => createMany.mock.calls.flatMap(([rows]) => rows as unknown[]);

  it('tells each household owner and household admin of an owing household, and the user of an owing user unit (#1645)', async () => {
    members = [member('owner-1', 'h1', 'Home'), member('admin-1', 'h1', 'Home')];

    await notifier.notifyStaged(ref, {
      household: [{ householdId: 'h1', permissionSlugs: ['games.read', 'plays.write'] }],
      user: [{ userId: 'u9', permissionSlugs: ['collections.read'] }],
    });

    const household = {
      consentScope: 'household',
      householdId: 'h1',
      householdName: 'Home',
      pluginSlug: 'sample',
      pluginName: 'Sample Plugin',
      version: '2.0.0',
      permissionSlugs: ['games.read', 'plays.write'],
    };
    expect(rowsWritten()).toEqual([
      { userId: 'owner-1', type: NotificationType.PluginUpdateStaged, payload: household },
      { userId: 'admin-1', type: NotificationType.PluginUpdateStaged, payload: household },
      {
        userId: 'u9',
        type: NotificationType.PluginUpdateStaged,
        payload: {
          consentScope: 'user',
          pluginSlug: 'sample',
          pluginName: 'Sample Plugin',
          version: '2.0.0',
          permissionSlugs: ['collections.read'],
        },
      },
    ]);
    // It counts notifications, not people: one person can hold several units.
    expect(Logger.prototype.log).toHaveBeenCalledWith(expect.stringContaining('Wrote 3 staged-update notifications'));
  });

  it('reads only household owners and household admins of live households (#1645)', async () => {
    await notifier.notifyStaged(ref, {
      household: [
        { householdId: 'h1', permissionSlugs: ['games.read'] },
        { householdId: 'h2', permissionSlugs: ['games.read'] },
      ],
      user: [],
    });

    expect(db.householdMember.findMany).toHaveBeenCalledTimes(1);
    expect(db.householdMember.findMany).toHaveBeenCalledWith({
      where: {
        householdId: { in: ['h1', 'h2'] },
        household: { deletedAt: null },
        role: { role: { name: { in: [SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin] } } },
      },
      select: { userId: true, householdId: true, household: { select: { name: true } } },
    });
  });

  it('gives a household admin of two households one notification for each (#1645)', async () => {
    members = [member('admin-1', 'h1', 'Home'), member('admin-1', 'h2', 'Club')];

    await notifier.notifyStaged(ref, {
      household: [
        { householdId: 'h1', permissionSlugs: ['games.read'] },
        { householdId: 'h2', permissionSlugs: ['plays.write'] },
      ],
      user: [],
    });

    expect(rowsWritten()).toEqual([
      expect.objectContaining({
        userId: 'admin-1',
        payload: expect.objectContaining({ householdId: 'h1', householdName: 'Home', permissionSlugs: ['games.read'] }),
      }),
      expect.objectContaining({
        userId: 'admin-1',
        payload: expect.objectContaining({
          householdId: 'h2',
          householdName: 'Club',
          permissionSlugs: ['plays.write'],
        }),
      }),
    ]);
  });

  it('gives a household admin of two households who also has a user unit three notifications, one per unit (#1645)', async () => {
    members = [member('admin-1', 'h1', 'Home'), member('admin-1', 'h2', 'Club')];

    await notifier.notifyStaged(ref, {
      household: [
        { householdId: 'h1', permissionSlugs: ['games.read'] },
        { householdId: 'h2', permissionSlugs: ['plays.write'] },
      ],
      user: [{ userId: 'admin-1', permissionSlugs: ['collections.read'] }],
    });

    expect(rowsWritten()).toEqual([
      expect.objectContaining({
        userId: 'admin-1',
        payload: expect.objectContaining({ consentScope: 'household', householdId: 'h1' }),
      }),
      expect.objectContaining({
        userId: 'admin-1',
        payload: expect.objectContaining({ consentScope: 'household', householdId: 'h2' }),
      }),
      expect.objectContaining({
        userId: 'admin-1',
        payload: expect.objectContaining({ consentScope: 'user', permissionSlugs: ['collections.read'] }),
      }),
    ]);
  });

  it('on activation sends review pending to owing units and update activated to settled units, and nothing twice (#1645)', async () => {
    members = [member('admin-1', 'h1', 'Home'), member('admin-2', 'h2', 'Club')];
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await notifier.notifyActivated(
      ref,
      {
        household: [{ householdId: 'h1', permissionSlugs: ['games.read'] }],
        user: [{ userId: 'u1', permissionSlugs: ['plays.write'] }],
      },
      // h1 and u1 are listed as settled too: a unit that owes is told it owes, never also that it owes nothing.
      { householdIds: ['h2', 'h1'], userIds: ['u2', 'u1'] },
    );

    // One member read covers the owing and the settled households.
    expect(db.householdMember.findMany).toHaveBeenCalledTimes(1);
    expect(createMany).toHaveBeenCalledTimes(2);

    expect(createMany.mock.calls[0][0]).toEqual([
      {
        userId: 'admin-1',
        type: NotificationType.PluginReviewPending,
        payload: {
          ...ref,
          consentScope: 'household',
          householdId: 'h1',
          householdName: 'Home',
          permissionSlugs: ['games.read'],
        },
      },
      {
        userId: 'u1',
        type: NotificationType.PluginReviewPending,
        payload: { ...ref, consentScope: 'user', permissionSlugs: ['plays.write'] },
      },
    ]);
    expect(createMany.mock.calls[1][0]).toEqual([
      {
        userId: 'admin-2',
        type: NotificationType.PluginUpdateActivated,
        payload: { ...ref, consentScope: 'household', householdId: 'h2', householdName: 'Club' },
      },
      { userId: 'u2', type: NotificationType.PluginUpdateActivated, payload: { ...ref, consentScope: 'user' } },
    ]);

    // The callers' lists are disjoint, so an overlap is a caller bug: dropped, and said.
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/2 .*sample/));
  });

  it('warns when a caller lists a unit twice, and still sends one notification per person per unit (#1645)', async () => {
    members = [member('admin-1', 'h1', 'Home')];
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await notifier.notifyStaged(ref, {
      household: [
        { householdId: 'h1', permissionSlugs: ['games.read'] },
        { householdId: 'h1', permissionSlugs: ['games.read'] },
      ],
      user: [
        { userId: 'u1', permissionSlugs: ['plays.write'] },
        { userId: 'u1', permissionSlugs: ['plays.write'] },
      ],
    });

    expect(rowsWritten().map((row) => (row as { userId: string }).userId)).toEqual(['admin-1', 'u1']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sample'));
  });

  it('reads and writes in chunks of CONSENT_NOTIFICATION_CHUNK (#1645)', async () => {
    const householdIds = Array.from({ length: 2_500 }, (_, index) => `h${index}`);
    const userIds = Array.from({ length: 2_500 }, (_, index) => `u${index}`);
    // One admin per household, so every read chunk's recipients must reach the rows.
    members = householdIds.map((householdId) => member(`a-${householdId}`, householdId));

    await notifier.notifyStaged(ref, {
      household: householdIds.map((householdId) => ({ householdId, permissionSlugs: ['games.read'] })),
      user: userIds.map((userId) => ({ userId, permissionSlugs: ['games.read'] })),
    });

    const reads = db.householdMember.findMany.mock.calls.map(
      ([args]) => (args as { where: { householdId: { in: string[] } } }).where.householdId.in,
    );
    expect(reads.map((ids) => ids.length)).toEqual([CONSENT_NOTIFICATION_CHUNK, CONSENT_NOTIFICATION_CHUNK, 500]);
    expect(reads.flat()).toEqual(householdIds);

    // 5,000 rows in five writes; the third mixes the last household rows with the first user rows.
    expect(createMany.mock.calls.map(([rows]) => (rows as unknown[]).length)).toEqual(
      Array.from({ length: 5 }, () => CONSENT_NOTIFICATION_CHUNK),
    );
    expect(rowsWritten().map((row) => (row as { userId: string }).userId)).toEqual([
      ...householdIds.map((householdId) => `a-${householdId}`),
      ...userIds,
    ]);
  });

  it('sends nothing and reads nothing when no unit is listed (#1645)', async () => {
    await notifier.notifyStaged(ref, NOTHING_OWED);
    await notifier.notifyActivated(ref, NOTHING_OWED, NOTHING_SETTLED);

    expect(db.householdMember.findMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });

  it('logs and resolves when the write fails (#1645)', async () => {
    const failure = new Error('db down');
    createMany.mockRejectedValue(failure);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(
      notifier.notifyStaged(ref, { household: [], user: [{ userId: 'u1', permissionSlugs: ['games.read'] }] }),
    ).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(expect.stringContaining('sample'), failure.stack);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('db down'), failure.stack);
  });

  it('still sends update activated when the review-pending write fails, and logs which write failed (#1645)', async () => {
    const failure = new Error('db down');
    createMany.mockRejectedValueOnce(failure);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(
      notifier.notifyActivated(
        ref,
        { household: [], user: [{ userId: 'u1', permissionSlugs: ['games.read'] }] },
        { householdIds: [], userIds: ['u2'] },
      ),
    ).resolves.toBeUndefined();

    expect(createMany).toHaveBeenCalledTimes(2);
    expect(createMany.mock.calls[1][0]).toEqual([
      expect.objectContaining({ userId: 'u2', type: NotificationType.PluginUpdateActivated }),
    ]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/review-pending.*sample.*db down/), failure.stack);
  });

  it('logs a failure that has no text of its own, and resolves (#1645)', async () => {
    // A null-prototype object has no toString, so String() would throw inside the catch.
    db.householdMember.findMany.mockRejectedValue(Object.assign(Object.create(null), { code: 'ECONNRESET' }) as never);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(
      notifier.notifyStaged(ref, { household: [{ householdId: 'h1', permissionSlugs: ['games.read'] }], user: [] }),
    ).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/sample.*: \[Object: null prototype\] \{ code: 'ECONNRESET' \}$/),
    );
  });

  it('logs a failure that is not an Error by its text, and resolves (#1645)', async () => {
    db.householdMember.findMany.mockRejectedValue('connection reset' as never);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(
      notifier.notifyActivated(ref, NOTHING_OWED, { householdIds: ['h1'], userIds: [] }),
    ).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(expect.stringMatching(/sample.*connection reset/));
    expect(createMany).not.toHaveBeenCalled();
  });
});
