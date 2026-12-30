import type { Prisma } from '@bge/database';
import { DatePrecision, GameCondition, GameRemovalReason } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, rawQueryText } from '@bge/testing';
import { Logger } from '@nestjs/common';
import type {
  CopyRevisionSource,
  CopyRevisionValues,
  RatingRevisionSource,
  RatingRevisionValues,
} from './collection-revisions';
import {
  copyRevisionValues,
  copyRevisionValuesSchema,
  describeRevisionProblem,
  isAlreadyTakenBackAs,
  parseRevisionValues,
  ratingRevisionValues,
  ratingRevisionValuesSchema,
  readableRevisions,
  recordCopyRevision,
  recordCopyRevisions,
  recordRatingRevision,
  restorableValues,
  restorableVersion,
  restoredCopyOf,
  restoredRatingOf,
  takeBackData,
} from './collection-revisions';

const asTx = (mock: MockDatabaseService): Prisma.TransactionClient => mock as unknown as Prisma.TransactionClient;

/** A copy's revision columns: nothing known, unless given (#1231). */
const source = (overrides: Partial<CopyRevisionSource> = {}): CopyRevisionSource => ({
  id: 'copy-1',
  releaseId: null,
  productVersionId: null,
  condition: null,
  acquiredOn: null,
  acquiredOnPrecision: null,
  acquiredFrom: null,
  pricePaidAmount: null,
  pricePaidCurrency: null,
  currentValueAmount: null,
  currentValueCurrency: null,
  note: null,
  removedAt: null,
  removedOn: null,
  removedOnPrecision: null,
  removeReason: null,
  storeId: null,
  ...overrides,
});

/** A removed copy that says everything a copy can (#1231). */
const FULL = source({
  releaseId: 'rel-1',
  condition: GameCondition.LikeNew,
  acquiredOn: new Date('2019-03-01T00:00:00Z'),
  acquiredOnPrecision: DatePrecision.Month,
  acquiredFrom: 'A friend',
  pricePaidAmount: 2500,
  pricePaidCurrency: 'USD',
  currentValueAmount: 4000,
  currentValueCurrency: 'EUR',
  note: 'The **deluxe** one',
  removedAt: new Date('2024-07-01T10:20:30.456Z'),
  removedOn: new Date('2024-01-01T00:00:00Z'),
  removedOnPrecision: DatePrecision.Year,
  removeReason: GameRemovalReason.Sold,
});

describe('copy revisions (#1231)', () => {
  describe('copyRevisionValues', () => {
    it('keeps every editable column, dates as ISO days and the removal as an ISO timestamp', () => {
      expect(copyRevisionValues(FULL)).toEqual({
        releaseId: 'rel-1',
        productVersionId: null,
        condition: GameCondition.LikeNew,
        acquiredOn: '2019-03-01',
        acquiredOnPrecision: DatePrecision.Month,
        acquiredFrom: 'A friend',
        pricePaidAmount: 2500,
        pricePaidCurrency: 'USD',
        currentValueAmount: 4000,
        currentValueCurrency: 'EUR',
        note: 'The **deluxe** one',
        removedAt: '2024-07-01T10:20:30.456Z',
        removedOn: '2024-01-01',
        removedOnPrecision: DatePrecision.Year,
        removeReason: GameRemovalReason.Sold,
        storeId: null,
      });
    });

    // A restore puts the store back, so the revision keeps it (#933).
    it('keeps the store a digital copy names, by id (#933)', () => {
      expect(copyRevisionValues(source({ storeId: 'store-steam' }))).toMatchObject({ storeId: 'store-steam' });
    });

    it('keeps the product version a copy names, by id (#1573)', () => {
      const values = copyRevisionValues(source({ productVersionId: 'ver-1' }));

      expect(values).toMatchObject({ productVersionId: 'ver-1' });
      expect(copyRevisionValuesSchema.safeParse(JSON.parse(JSON.stringify(values)))).toEqual({
        success: true,
        data: values,
      });
    });

    // The copy's own id is the revision's `copyId`, not one of its values.
    it('keeps no id', () => {
      expect(copyRevisionValues(FULL)).not.toHaveProperty('id');
    });

    it('reads back through its own schema', () => {
      const stored = JSON.parse(JSON.stringify(copyRevisionValues(FULL)));

      expect(copyRevisionValuesSchema.safeParse(stored)).toEqual({ success: true, data: copyRevisionValues(FULL) });
      expect(copyRevisionValuesSchema.safeParse(copyRevisionValues(source())).success).toBe(true);
    });

    it('reads a store back through its own schema (#933)', () => {
      const values = copyRevisionValues(source({ storeId: 'store-steam' }));
      const stored = JSON.parse(JSON.stringify(values));

      expect(copyRevisionValuesSchema.safeParse(stored)).toEqual({ success: true, data: values });
    });
  });

  describe('copyRevisionValuesSchema', () => {
    const valid = copyRevisionValues(FULL);

    // The values are read back from a JSON column, data from outside the
    // process: what the copy's CHECK constraints would refuse is refused here,
    // so a restore never fails on one (#1231).
    it.each<[string, Partial<Record<keyof CopyRevisionValues, unknown>>]>([
      ['an amount without its currency', { pricePaidCurrency: null }],
      ['a currency without its amount', { currentValueAmount: null }],
      ['a negative amount', { pricePaidAmount: -1 }],
      ['an amount past the column', { pricePaidAmount: 2147483648 }],
      ['a fractional amount', { pricePaidAmount: 1.5 }],
      ['a currency that is not three capitals', { pricePaidCurrency: 'usd' }],
      ['a date without its precision', { acquiredOnPrecision: null }],
      ['a precision without its date', { removedOn: null }],
      ['a date that is not an ISO day', { acquiredOn: '2019-03' }],
      ['an unknown precision', { removedOnPrecision: 'Week' }],
      ['an unknown condition', { condition: 'Shiny' }],
      ['a removal date without a removal', { removedAt: null, removeReason: null }],
      ['a removal reason without a removal', { removedAt: null, removedOn: null, removedOnPrecision: null }],
      ['a removal stamp that is not a timestamp', { removedAt: 'yesterday' }],
      ['a missing column', { note: undefined }],
      ['an empty product version id', { productVersionId: '' }],
      ['an empty store id', { storeId: '' }],
      ['a store id that is not text', { storeId: 7 }],
    ])('refuses %s', (_, change) => {
      expect(copyRevisionValuesSchema.safeParse({ ...valid, ...change }).success).toBe(false);
    });

    // The store column came after revisions did: one kept before it says
    // nothing of a store, and still reads back, as naming none (#933).
    it('a revision kept before the store column parses with storeId null (#933)', () => {
      const beforeStores: Partial<CopyRevisionValues> = { ...copyRevisionValues(FULL) };
      delete beforeStores.storeId;

      expect(copyRevisionValuesSchema.safeParse(beforeStores)).toEqual({
        success: true,
        data: { ...copyRevisionValues(FULL), storeId: null },
      });
    });

    it('a revision kept before the product version column parses with productVersionId null (#1573)', () => {
      const beforeVersions: Partial<CopyRevisionValues> = { ...copyRevisionValues(FULL) };
      delete beforeVersions.productVersionId;

      expect(copyRevisionValuesSchema.safeParse(beforeVersions)).toEqual({
        success: true,
        data: { ...copyRevisionValues(FULL), productVersionId: null },
      });
    });

    it('refuses what is not an object', () => {
      expect(copyRevisionValuesSchema.safeParse('values').success).toBe(false);
      expect(copyRevisionValuesSchema.safeParse(null).success).toBe(false);
    });
  });

  describe('describeRevisionProblem', () => {
    // nestjs-pino drops an Error argument, so the problem is logged as one
    // line of text (#1231).
    it('names each failing path on one line', () => {
      const parsed = copyRevisionValuesSchema.safeParse({ ...copyRevisionValues(FULL), note: 7, condition: 'Shiny' });

      if (parsed.success) {
        throw new Error('the values were meant to fail the schema');
      }

      const described = describeRevisionProblem(parsed.error);
      expect(described).not.toContain('\n');
      expect(described).toContain('note');
      expect(described).toContain('condition');
    });
  });

  describe('recordCopyRevision', () => {
    it("writes the copy's values as a revision of it", async () => {
      const tx = createMockDatabaseService();

      await recordCopyRevision(asTx(tx), FULL);

      expect(tx.collectionCopyRevision.createMany).toHaveBeenCalledWith({
        data: [{ copyId: 'copy-1', values: copyRevisionValues(FULL) }],
      });
    });

    it('writes one revision per copy, in one statement', async () => {
      const tx = createMockDatabaseService();

      await recordCopyRevisions(asTx(tx), [FULL, source({ id: 'copy-2', note: 'Sleeved' })]);

      expect(tx.collectionCopyRevision.createMany).toHaveBeenCalledTimes(1);
      expect(tx.collectionCopyRevision.createMany).toHaveBeenCalledWith({
        data: [
          { copyId: 'copy-1', values: copyRevisionValues(FULL) },
          { copyId: 'copy-2', values: expect.objectContaining({ note: 'Sleeved' }) },
        ],
      });
    });

    it('writes nothing for no copies', async () => {
      const tx = createMockDatabaseService();

      await recordCopyRevisions(asTx(tx), []);

      expect(tx.collectionCopyRevision.createMany).not.toHaveBeenCalled();
    });
  });

  // A deleted product is only stamped, so its foreign key never says it went:
  // the read asks. It asks for no read rule, as the history is the owner's.
  describe('restorableVersion (#1573)', () => {
    it("gives back a live version of the entry's product, held after the product until the restore commits", async () => {
      const tx = createMockDatabaseService();
      tx.$queryRaw.mockResolvedValue([{ id: 'ver-1' }] as never);

      await expect(restorableVersion(asTx(tx), 'ver-1', 'prod-1')).resolves.toBe('ver-1');

      const [[product], [version]] = tx.$queryRaw.mock.calls as unknown as [Prisma.Sql][];
      expect(rawQueryText(product)).toBe('SELECT id FROM products WHERE id = ? FOR KEY SHARE');
      expect(product.values).toEqual(['prod-1']);
      expect(rawQueryText(version)).toBe(
        'SELECT id FROM products WHERE id = ? AND parent_id = ? AND deleted_at IS NULL FOR SHARE',
      );
      expect(version.values).toEqual(['ver-1', 'prod-1']);
    });

    it('gives back none once it is gone', async () => {
      const tx = createMockDatabaseService();
      tx.$queryRaw.mockResolvedValue([] as never);

      await expect(restorableVersion(asTx(tx), 'ver-1', 'prod-1')).resolves.toBeNull();
    });
  });

  describe('restoredCopyOf', () => {
    it('describes the copy as a user would send it, and its removal as stored', () => {
      expect(restoredCopyOf(copyRevisionValues(FULL))).toEqual({
        description: {
          acquiredFrom: 'A friend',
          acquiredOn: '2019-03',
          condition: GameCondition.LikeNew,
          currentValue: { amount: 4000, currency: 'EUR' },
          note: 'The **deluxe** one',
          pricePaid: { amount: 2500, currency: 'USD' },
        },
        removal: {
          removedAt: new Date('2024-07-01T10:20:30.456Z'),
          removedOn: { on: new Date('2024-01-01T00:00:00Z'), precision: DatePrecision.Year },
          removeReason: GameRemovalReason.Sold,
        },
      });
    });

    it('restores an owned copy as unknown wherever it said nothing', () => {
      expect(restoredCopyOf(copyRevisionValues(source()))).toEqual({
        description: {
          acquiredFrom: null,
          acquiredOn: null,
          condition: null,
          currentValue: null,
          note: null,
          pricePaid: null,
        },
        removal: { removedAt: null, removedOn: null, removeReason: null },
      });
    });

    // The column holds the first day of the period; a stored day inside one
    // is read at its precision, so the restore writes the period's start.
    it('reads a stored date at its precision', () => {
      const values = {
        ...copyRevisionValues(source()),
        acquiredOn: '2019-03-15',
        acquiredOnPrecision: DatePrecision.Year,
      };

      expect(restoredCopyOf(values).description.acquiredOn).toBe('2019');
    });

    // The revisions list spreads the description onto the wire, where the
    // store shows as its summary, so the caller resolves it, as it does the
    // release (#933).
    it('leaves the store to its caller, as it leaves the release (#933)', () => {
      const { description } = restoredCopyOf(copyRevisionValues(source({ storeId: 'store-steam' })));

      expect(description).not.toHaveProperty('storeId');
      expect(description).not.toHaveProperty('store');
    });
  });
});

/** A rating change's revision columns: a 7 on 2019-03, unless given (#1231). */
const ratingSource = (overrides: Partial<RatingRevisionSource> = {}): RatingRevisionSource => ({
  id: 'rc-1',
  occurredOn: new Date('2019-03-01T00:00:00Z'),
  occurredOnPrecision: DatePrecision.Month,
  rating: 7,
  ...overrides,
});

describe('rating change revisions (#1231)', () => {
  describe('ratingRevisionValues', () => {
    it("keeps the change's rating and its date as an ISO day at its precision, and no id", () => {
      expect(ratingRevisionValues(ratingSource())).toEqual({
        occurredOn: '2019-03-01',
        occurredOnPrecision: DatePrecision.Month,
        rating: 7,
      });
    });

    it('keeps a clearing and an unknown date as nulls', () => {
      expect(ratingRevisionValues(ratingSource({ occurredOn: null, occurredOnPrecision: null, rating: null }))).toEqual(
        { occurredOn: null, occurredOnPrecision: null, rating: null },
      );
    });

    it('reads back through its own schema, from JSON', () => {
      const stored = JSON.parse(JSON.stringify(ratingRevisionValues(ratingSource())));

      expect(ratingRevisionValuesSchema.safeParse(stored)).toEqual({
        success: true,
        data: ratingRevisionValues(ratingSource()),
      });
    });
  });

  // Read back from a JSON column, the values are data from outside the
  // process: what the change's CHECK constraints would refuse is refused here,
  // so a restore never fails on one.
  describe('ratingRevisionValuesSchema', () => {
    const valid = ratingRevisionValues(ratingSource());

    it.each<[string, Partial<Record<keyof RatingRevisionValues, unknown>>]>([
      ['a rating of 0', { rating: 0 }],
      ['a rating of 11', { rating: 11 }],
      ['a fractional rating', { rating: 7.5 }],
      ['a rating that is text', { rating: '7' }],
      ['a date without its precision', { occurredOnPrecision: null }],
      ['a precision without its date', { occurredOn: null }],
      ['a date that is not an ISO day', { occurredOn: '2019-03' }],
      ['an unknown precision', { occurredOnPrecision: 'Week' }],
      ['a missing column', { rating: undefined }],
    ])('refuses %s', (_, change) => {
      expect(ratingRevisionValuesSchema.safeParse({ ...valid, ...change }).success).toBe(false);
    });

    it('refuses what is not an object', () => {
      expect(ratingRevisionValuesSchema.safeParse(null).success).toBe(false);
    });
  });

  describe('recordRatingRevision', () => {
    it("writes the change's values as a revision of it", async () => {
      const tx = createMockDatabaseService();

      await recordRatingRevision(asTx(tx), ratingSource());

      expect(tx.collectionRatingRevision.create).toHaveBeenCalledWith({
        data: { ratingChangeId: 'rc-1', values: ratingRevisionValues(ratingSource()) },
        select: { id: true },
      });
    });
  });

  describe('restoredRatingOf', () => {
    it('reads the date at its precision, so the restore writes the first day of its period', () => {
      expect(
        restoredRatingOf({ occurredOn: '2019-03-15', occurredOnPrecision: DatePrecision.Year, rating: 4 }),
      ).toEqual({ occurredOn: { on: new Date('2019-01-01T00:00:00Z'), precision: DatePrecision.Year }, rating: 4 });
    });

    it('restores an unknown date as unknown', () => {
      expect(restoredRatingOf({ occurredOn: null, occurredOnPrecision: null, rating: null })).toEqual({
        occurredOn: null,
        rating: null,
      });
    });
  });

  describe('parseRevisionValues', () => {
    it('answers the parsed values', () => {
      const logger = new Logger('test');

      expect(
        parseRevisionValues(ratingRevisionValuesSchema, ratingRevisionValues(ratingSource()), logger, 'Revision rev-1'),
      ).toEqual(ratingRevisionValues(ratingSource()));
    });

    it("answers null for values that fail the schema, and logs one line that names the revision's subject", () => {
      const logger = new Logger('test');
      const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      expect(parseRevisionValues(ratingRevisionValuesSchema, { rating: 99 }, logger, 'Revision rev-1')).toBeNull();
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/^Revision rev-1 can't be read back: .*rating/));
      expect(String(error.mock.calls[0]?.[0])).not.toContain('\n');
    });
  });
});

// The shapes the copy and the rating change routes share, defined once (#1231).
describe('what copies and rating changes share (#1231)', () => {
  const logger = { error: jest.fn() };
  const good = { occurredOn: '2019-03-02', occurredOnPrecision: DatePrecision.Day, rating: 7 };
  const bad = { occurredOn: null, occurredOnPrecision: null, rating: 11 };

  afterEach(() => jest.clearAllMocks());

  it('a revisions list keeps the revisions that read back, in order, and logs one line for each that fails', () => {
    const revisions = [
      { createdAt: new Date('2026-11-27T00:00:00Z'), id: 'rev-bad', values: bad },
      { createdAt: new Date('2026-11-26T00:00:00Z'), id: 'rev-ok', values: good },
    ];

    const readable = readableRevisions(ratingRevisionValuesSchema, revisions, logger, (id) => `Revision ${id}`);

    expect(readable).toEqual([{ revision: revisions[1], values: good }]);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Revision rev-bad'));
  });

  it.each([
    ['no revision found', null],
    ['values that fail the schema', { values: bad }],
  ])('a restore of %s answers COLLECTION_REVISION_NOT_FOUND', (_, found) => {
    expect(() => restorableValues(ratingRevisionValuesSchema, found, 'rev-1', logger, 'Revision rev-1')).toThrow(
      expect.objectContaining({ status: 404, code: 'COLLECTION_REVISION_NOT_FOUND' }),
    );
  });

  it('a restore reads the values of the revision found', () => {
    expect(restorableValues(ratingRevisionValuesSchema, { values: good }, 'rev-1', logger, 'Revision rev-1')).toEqual(
      good,
    );
  });

  // ADR 0002: a take-back or its undo already in effect is answered, not written.
  it.each([
    ['a take-back of a row taken back', new Date(), true, true],
    ['a take-back of a row not taken back', null, true, false],
    ['an undo of a row not taken back', null, false, true],
    ['an undo of a row taken back', new Date(), false, false],
  ])('%s: whether it is already as asked', (_, retractedAt, takenBack, already) => {
    expect(isAlreadyTakenBackAs({ retractedAt }, takenBack)).toBe(already);
  });

  it('a take-back stamps the row taken back and edited by the user; its undo clears the take-back', () => {
    const now = new Date('2026-11-27T10:00:00Z');

    expect(takeBackData(true, now)).toEqual({ editedByUserAt: now, retractedAt: now });
    expect(takeBackData(false, now)).toEqual({ editedByUserAt: now, retractedAt: null });
  });
});
