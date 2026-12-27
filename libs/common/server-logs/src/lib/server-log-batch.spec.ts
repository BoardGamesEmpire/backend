import { ServerLogBatch } from './server-log-batch';

const line = (msg: string): string => `{"level":30,"time":1,"msg":"${msg}"}\n`;

/** A line of exactly `length` characters. */
const lineOfLength = (length: number): string => line('x'.repeat(length - line('').length));

describe('ServerLogBatch (#876)', () => {
  let batch: ServerLogBatch;

  beforeEach(() => {
    batch = new ServerLogBatch();
  });

  afterEach(() => jest.restoreAllMocks());

  it('starts empty, and takes nothing', () => {
    expect(batch.isEmpty).toBe(true);
    expect(batch.take()).toEqual({});
  });

  it('takes the records by level, each level in the order added', () => {
    batch.add('info', line('one'));
    batch.add('error', line('two'));
    batch.add('info', line('three'));

    expect(batch.isEmpty).toBe(false);
    const levels = batch.take();

    expect(levels.info?.records.map(({ message }) => message)).toEqual(['one', 'three']);
    expect(levels.error?.records.map(({ message }) => message)).toEqual(['two']);
    expect(levels.info?.dropped).toBe(0);
    expect(Object.keys(levels).sort()).toEqual(['error', 'info']);
  });

  it('keeps at most 500 records and 262,144 characters, and counts what it drops by level (#876)', () => {
    for (let count = 0; count < 500; count++) {
      batch.add('info', line(String(count)));
    }

    batch.add('info', line('over'));
    batch.add('debug', line('over'));
    batch.add('debug', line('over'));
    const byCount = batch.take();

    expect(byCount.info?.records).toHaveLength(500);
    expect(byCount.info?.dropped).toBe(1);
    expect(byCount.debug).toEqual({ dropped: 2, records: [] });

    batch.add('info', lineOfLength(262_000));
    batch.add('info', lineOfLength(144));
    batch.add('warn', line('over'));
    const bySize = batch.take();

    expect(bySize.info?.records).toHaveLength(2);
    expect(bySize.info?.dropped).toBe(0);
    expect(bySize.warn).toEqual({ dropped: 1, records: [] });
  });

  it('still keeps a line that fits after one that did not', () => {
    batch.add('info', lineOfLength(262_000));
    batch.add('info', lineOfLength(200));
    batch.add('info', lineOfLength(100));

    const levels = batch.take();

    expect(levels.info?.records).toHaveLength(2);
    expect(levels.info?.dropped).toBe(1);
  });

  // An oversized line is held as its record, which is a few characters.
  it('counts an oversized line as 64 characters toward the limit (#876)', () => {
    batch.add('info', lineOfLength(262_144 - 64));
    batch.add('error', lineOfLength(300_000));
    batch.add('error', line(''));
    const levels = batch.take();

    expect(levels.error?.records).toHaveLength(1);
    expect(levels.error?.records[0]).toMatchObject({ message: null, truncated: true });
    expect(levels.error?.dropped).toBe(1);
    expect(levels.info?.records).toHaveLength(1);
  });

  it('is empty again once taken, dropped counts included', () => {
    batch.add('info', lineOfLength(262_144));
    batch.add('info', line('over'));
    batch.take();

    expect(batch.isEmpty).toBe(true);
    expect(batch.take()).toEqual({});

    batch.add('info', lineOfLength(262_144));
    expect(batch.take().info).toMatchObject({ dropped: 0 });
  });

  // Parsing waits for the flush, so a line that is dropped, or whose batch is
  // never sent, costs nothing.
  it('turns lines into records when they are taken, not when they are added', () => {
    const parse = jest.spyOn(JSON, 'parse');

    batch.add('info', line('one'));
    batch.add('info', line('two'));
    expect(parse).not.toHaveBeenCalled();

    batch.take();
    expect(parse).toHaveBeenCalledTimes(2);
  });
});
