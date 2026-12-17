import { OccurrenceStatus, Prisma } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { Http } from '@status/codes';
import type { DateWriteForbiddenKey } from './date-write';
import { readDateWithinCeiling, readWithinCeiling, rethrowDateWriteFailure } from './date-write';

const COND = { id: 'sentinel-condition' };
const ref = { eventId: 'event-1', occurrenceId: 'occ-1' };

describe('readDateWithinCeiling (#1747)', () => {
  let db: MockDatabaseService;

  beforeEach(() => {
    db = createMockDatabaseService();
  });

  it('reads the date within the ceiling, with the columns asked for (#1747)', async () => {
    db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1', status: OccurrenceStatus.Proposed } as never);

    await expect(
      readDateWithinCeiling(db as never, ref, [COND], { id: true, status: true }, 'common.forbidden.update'),
    ).resolves.toEqual({ id: 'occ-1', status: OccurrenceStatus.Proposed });
    expect(db.eventOccurrence.findUnique).toHaveBeenCalledTimes(1);
    expect(db.eventOccurrence.findUnique).toHaveBeenCalledWith({
      where: { id: 'occ-1', eventId: 'event-1', AND: [COND] },
      select: { id: true, status: true },
    });
  });

  // Authority before state: a caller outside the ceiling learns nothing of
  // the date's state, only that it may not change it (#677, #1747).
  it.each(['common.forbidden.update', 'common.forbidden.remove'] as const)(
    'answers 403 with %s for a date in the event that the ceiling leaves out (#1747)',
    async (forbiddenKey) => {
      db.eventOccurrence.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'occ-1' } as never);

      await expect(readDateWithinCeiling(db as never, ref, [COND], { status: true }, forbiddenKey)).rejects.toThrow(
        new ForbiddenException(t(forbiddenKey)),
      );
      expect(db.eventOccurrence.findUnique).toHaveBeenLastCalledWith({
        where: { id: 'occ-1', eventId: 'event-1' },
        select: { id: true },
      });
    },
  );

  // A date that lost a race to its removal answers as one arriving second
  // would (#1064).
  it('answers 404 for a date not in the event (#1747)', async () => {
    db.eventOccurrence.findUnique.mockResolvedValue(null);

    await expect(
      readDateWithinCeiling(db as never, ref, [COND], { status: true }, 'common.forbidden.update'),
    ).rejects.toThrow(
      new NotFoundException(t('errors.occurrence.not_found', { occurrenceId: 'occ-1', eventId: 'event-1' })),
    );
  });
});

// The same read for any record beneath a date, such as a check-in (#1748).
describe('readWithinCeiling (#1748)', () => {
  const notFound = () => new NotFoundException('not here');

  it('answers the record read within the ceiling, without asking whether it is there (#1748)', async () => {
    const present = jest.fn();

    await expect(
      readWithinCeiling({ withinCeiling: async () => ({ id: 'ci-1' }), present }, notFound, 'common.forbidden.remove'),
    ).resolves.toEqual({ id: 'ci-1' });
    expect(present).not.toHaveBeenCalled();
  });

  it('answers 403 with the key for a record the ceiling leaves out (#1748)', async () => {
    await expect(
      readWithinCeiling(
        { withinCeiling: async () => null, present: async () => ({ id: 'ci-1' }) },
        notFound,
        'common.forbidden.remove',
      ),
    ).rejects.toThrow(new ForbiddenException(t('common.forbidden.remove')));
  });

  it('answers the caller’s not-found for a record that isn’t there (#1748)', async () => {
    await expect(
      readWithinCeiling(
        { withinCeiling: async () => null, present: async () => null },
        notFound,
        'common.forbidden.remove',
      ),
    ).rejects.toThrow(notFound());
  });
});

describe('rethrowDateWriteFailure (#1747)', () => {
  const logger = new Logger('date-write.spec');
  let debugLog: jest.SpyInstance;
  let errorLog: jest.SpyInstance;

  beforeEach(() => {
    debugLog = jest.spyOn(logger, 'debug').mockImplementation(() => undefined);
    errorLog = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const thrown = (error: unknown, forbiddenKey: DateWriteForbiddenKey) => {
    try {
      rethrowDateWriteFailure(logger, error, 'Updating occurrence occ-1 for event event-1', forbiddenKey);
    } catch (caught) {
      return caught;
    }

    throw new Error('rethrowDateWriteFailure returned');
  };

  // A refusal the route is specified to give logs nothing (#238).
  it('rethrows a refusal below 500 as it is, logging nothing (#1747)', () => {
    const refusal = new CodedHttpException(Http.BadRequest, 'OCCURRENCE_ENDED', t('errors.occurrence.live.ended'));

    expect(thrown(refusal, 'common.forbidden.update')).toBe(refusal);
    expect(debugLog).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  });

  it.each(['common.forbidden.create', 'common.forbidden.update', 'common.forbidden.remove'] as const)(
    'answers 403 with %s for a scoped write that matched no row, logged at debug (#1747)',
    (forbiddenKey) => {
      const p2025 = new Prisma.PrismaClientKnownRequestError('No record was found.', {
        code: 'P2025',
        clientVersion: 'test',
      });

      expect(thrown(p2025, forbiddenKey)).toEqual(new ForbiddenException(t(forbiddenKey)));
      expect(debugLog).toHaveBeenCalledWith(
        'Updating occurrence occ-1 for event event-1: the scoped write matched no row',
      );
      expect(errorLog).not.toHaveBeenCalled();
    },
  );

  it('logs any other failure with its message and stack, and rethrows it (#1747)', () => {
    const failure = new Error('db down');

    expect(thrown(failure, 'common.forbidden.update')).toBe(failure);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringMatching(/^Error updating occurrence occ-1 for event event-1.*db down/),
      failure.stack,
    );
  });
});
