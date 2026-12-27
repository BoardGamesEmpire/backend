import type { Prisma, PrismaClient } from '@bge/database';
import { createMockDatabaseService, rawQueryText } from '@bge/testing';
import { releaseUserStamps, USER_STAMPS } from './release-user-stamps';

describe('releaseUserStamps', () => {
  /** The statements run for a user whose stamps are on `events`, with what each was given. */
  const releasedFrom = async (events: ReadonlyArray<{ readonly id: string }>) => {
    const db = createMockDatabaseService();
    const statements: Array<{ readonly text: string; readonly values: readonly unknown[] }> = [];
    const record = (query: unknown) => {
      statements.push({ text: rawQueryText(query), values: (query as Prisma.Sql).values });
    };

    db.$queryRaw.mockImplementation((async (query: unknown) => (record(query), events)) as never);
    db.$executeRaw.mockImplementation((async (query: unknown) => (record(query), 0)) as never);
    db.$transaction.mockImplementation(((work: (tx: typeof db) => Promise<unknown>) => work(db)) as never);

    await releaseUserStamps(db as unknown as PrismaClient, 'u1');

    return statements;
  };

  // A stamp made after the lock was taken is on an event this doesn't hold.
  // Clearing it would lock that event's date with the event itself unheld.
  it('clears stamps only on the events it locked (#1655)', async () => {
    const [, events, dates] = await releasedFrom([{ id: 'e1' }, { id: 'e2' }]);

    expect(events.text).toMatch(/ AND id IN \(\?,\s?\?\)$/);
    expect(events.values.slice(-2)).toEqual(['e1', 'e2']);
    expect(dates.text).toMatch(/ AND event_id IN \(\?,\s?\?\)$/);
    expect(dates.values.slice(-2)).toEqual(['e1', 'e2']);
  });

  it('writes nothing for a user who stamped no event', async () => {
    expect(await releasedFrom([])).toHaveLength(1);
  });

  // The columns themselves are checked against the database's foreign keys in
  // `apps/api-e2e/src/auth/user-removal.spec.ts`.
  it('locks the events in id order before clearing a stamp, all in one transaction (#1655)', async () => {
    const db = createMockDatabaseService();
    const statements: string[] = [];
    const record = async (query: unknown) => {
      statements.push(rawQueryText(query));

      return [{ id: 'e1' }];
    };

    db.$queryRaw.mockImplementation(record as never);
    db.$executeRaw.mockImplementation(record as never);
    db.$transaction.mockImplementation((async (work: (tx: typeof db) => Promise<unknown>) => {
      statements.push('begin');
      await work(db);
      statements.push('commit');
    }) as never);

    await releaseUserStamps(db as unknown as PrismaClient, 'u1');

    expect(statements).toEqual([
      'begin',
      expect.stringMatching(/^SELECT .* ORDER BY e\.id FOR NO KEY UPDATE$/),
      expect.stringMatching(/^UPDATE events /),
      expect.stringMatching(/^UPDATE event_occurrences /),
      'commit',
    ]);

    for (const column of USER_STAMPS.events) {
      expect(statements[2]).toContain(`${column} = NULLIF(${column}, ?)`);
    }

    for (const column of USER_STAMPS.event_occurrences) {
      expect(statements[3]).toContain(`${column} = NULLIF(${column}, ?)`);
    }
  });
});
