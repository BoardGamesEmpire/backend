import { PlayFlagStatus } from '@bge/database';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { FlagArranged } from './play-fixtures';
import { arrangeFlag, arrangePlay, arrangeUser, refusalOf } from './play-fixtures';

/**
 * What the play flags' table guarantees on its own, in Postgres (#2012).
 *
 * A flag is open until someone settles it, by fixing the play or dismissing the
 * flag, and when it was settled always says so. It outlives the accounts of
 * whoever raised it and whoever settled it, and goes with its play.
 *
 * Each refusal names its constraint, so a test can't pass on a row refused for
 * some other reason.
 */
describe("the play flags' table (#2012)", () => {
  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  const SETTLED = [PlayFlagStatus.Fixed, PlayFlagStatus.Dismissed] as const;
  const SETTLED_AT = new Date('2026-12-20T20:00:00.000Z');

  const flag = async (given: Partial<FlagArranged> = {}) =>
    arrangeFlag(db.client, {
      authorId: await arrangeUser(db.client),
      playId: given.playId ?? (await arrangePlay(db.client, {})),
      ...given,
    });
  const flagOf = (id: string) => db.client.playFlag.findUniqueOrThrow({ where: { id } });

  it('is open until someone settles it', async () => {
    await expect(flagOf(await flag())).resolves.toMatchObject({
      dismissalReason: null,
      settledAt: null,
      settledById: null,
      status: PlayFlagStatus.Open,
    });
  });

  it.each([
    ['empty', ''],
    ['only spaces', '   '],
    ['a tab and a line break', '\t\n'],
  ])('refuses a flag whose text is %s', async (_name, text) => {
    await expect(refusalOf(flag({ text }))).resolves.toContain('play_flags_says_something');
  });

  describe('when it was settled', () => {
    it.each(SETTLED)('refuses a flag that is %s without a time', async (status) => {
      await expect(refusalOf(flag({ status }))).resolves.toContain('play_flags_settled_at_when_settled');
    });

    it('refuses a time on an open flag', async () => {
      await expect(refusalOf(flag({ settledAt: SETTLED_AT }))).resolves.toContain('play_flags_settled_at_when_settled');
    });
  });

  describe('who settled it', () => {
    it('refuses a name on an open flag', async () => {
      await expect(refusalOf(flag({ settledById: await arrangeUser(db.client) }))).resolves.toContain(
        'play_flags_settled_by_only_when_settled',
      );
    });

    it.each(SETTLED)('takes a flag that is %s with a name, and without one', async (status) => {
      const settledById = await arrangeUser(db.client);

      await expect(flagOf(await flag({ status, settledAt: SETTLED_AT, settledById }))).resolves.toMatchObject({
        settledAt: SETTLED_AT,
        settledById,
        status,
      });
      await expect(flagOf(await flag({ status, settledAt: SETTLED_AT }))).resolves.toMatchObject({
        settledById: null,
        status,
      });
    });
  });

  describe('why it was dismissed', () => {
    const dismissed = { settledAt: SETTLED_AT, status: PlayFlagStatus.Dismissed };

    it('takes a dismissal with a reason, and without one', async () => {
      const dismissalReason = 'We checked the photo of the board.';

      await expect(flagOf(await flag({ ...dismissed, dismissalReason }))).resolves.toMatchObject({ dismissalReason });
      await expect(flagOf(await flag(dismissed))).resolves.toMatchObject({ dismissalReason: null });
    });

    it.each(['', '  ', '\n'])('refuses a reason that says nothing: %j', async (dismissalReason) => {
      await expect(refusalOf(flag({ ...dismissed, dismissalReason }))).resolves.toContain(
        'play_flags_reason_only_when_dismissed',
      );
    });

    it.each([
      ['open', { status: PlayFlagStatus.Open }],
      ['fixed', { settledAt: SETTLED_AT, status: PlayFlagStatus.Fixed }],
    ])('refuses a reason on a flag that is %s', async (_name, given) => {
      await expect(refusalOf(flag({ ...given, dismissalReason: 'Not what happened.' }))).resolves.toContain(
        'play_flags_reason_only_when_dismissed',
      );
    });
  });

  describe('what a delete leaves', () => {
    it('keeps a flag and its text when the accounts that raised and settled it are deleted', async () => {
      const [authorId, settledById] = [await arrangeUser(db.client), await arrangeUser(db.client)];
      const settled = { settledAt: SETTLED_AT, settledById, status: PlayFlagStatus.Fixed };
      const text = 'The blue side had 42, not 24.';
      const id = await flag({ authorId, text, ...settled });

      await db.client.user.delete({ where: { id: settledById } });
      await expect(flagOf(id)).resolves.toMatchObject({ ...settled, authorId, settledById: null, text });

      await db.client.user.delete({ where: { id: authorId } });
      await expect(flagOf(id)).resolves.toMatchObject({ ...settled, authorId: null, settledById: null, text });
    });

    it("deletes a play's flags with it, and no other play's", async () => {
      const [playId, elsewhere] = [await arrangePlay(db.client, {}), await arrangePlay(db.client, {})];
      const [gone, kept] = [await flag({ playId }), await flag({ playId: elsewhere })];

      await db.client.play.delete({ where: { id: playId } });

      await expect(
        db.client.playFlag.findMany({ where: { id: { in: [gone, kept] } }, select: { id: true } }),
      ).resolves.toEqual([{ id: kept }]);
    });
  });
});
