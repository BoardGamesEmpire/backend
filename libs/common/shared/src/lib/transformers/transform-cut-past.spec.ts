import { plainToInstance, Type } from 'class-transformer';
import { TransformAsSent } from './transform-as-sent';
import { TransformCutPast } from './transform-cut-past';

class Entry {
  id?: unknown;
}

class Sample {
  @TransformAsSent()
  @TransformCutPast(2)
  ids?: unknown;

  @TransformCutPast(2)
  @Type(() => Entry)
  entries?: Entry[];
}

describe('TransformCutPast (#49)', () => {
  // Mirror the global ValidationPipe options (apps/api/src/main.ts).
  const toSample = (plain: Record<string, unknown>): Sample =>
    plainToInstance(Sample, plain, { enableImplicitConversion: true });

  it('leaves a list up to the limit whole', () => {
    expect(toSample({ ids: [] }).ids).toEqual([]);
    expect(toSample({ ids: ['a', 'b'] }).ids).toEqual(['a', 'b']);
  });

  it('keeps one entry past the limit, so the size check still fails', () => {
    expect(toSample({ ids: ['a', 'b', 'c'] }).ids).toEqual(['a', 'b', 'c']);
    expect(toSample({ ids: ['a', 'b', 'c', 'd', 'e'] }).ids).toEqual(['a', 'b', 'c']);
  });

  it('keeps the entries of a nested list as their class', () => {
    const { entries } = toSample({ entries: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }] });

    expect(entries).toHaveLength(3);
    expect(entries?.every((entry) => entry instanceof Entry)).toBe(true);
  });

  it.each([['a string'], [5], [null], [undefined], [{ length: 9 }]])('passes %j through', (value) => {
    expect(toSample({ ids: value }).ids).toEqual(value);
  });
});
