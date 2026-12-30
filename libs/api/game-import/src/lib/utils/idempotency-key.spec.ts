import { importJobKey, productImportJobKey } from './idempotency-key';

describe('importJobKey', () => {
  it('keys one external id at two DataGateways apart, since each numbers its own games (#122)', () => {
    expect(importJobKey('batch-1', 'igdb', '13')).not.toBe(importJobKey('batch-1', 'bgg', '13'));
  });

  it('keys two games apart whatever characters their ids hold', () => {
    expect(importJobKey('batch-1', 'a', 'b:13')).not.toBe(importJobKey('batch-1', 'a:b', '13'));
    expect(importJobKey('batch-1', 'a', 'b","13')).not.toBe(importJobKey('batch-1', 'a","b', '13'));
  });

  it('keys the same game in two batches apart, so importing it again is not a duplicate', () => {
    expect(importJobKey('batch-2', 'bgg', '13')).not.toBe(importJobKey('batch-1', 'bgg', '13'));
  });
});

describe('productImportJobKey (#1576)', () => {
  it('keys a product and a game with one external id apart, so a batch holding both has a job each', () => {
    expect(productImportJobKey('batch-1', 'bgg', 'thing:13')).not.toBe(importJobKey('batch-1', 'bgg', 'thing:13'));
  });

  it('keys two products apart whatever characters their ids hold', () => {
    expect(productImportJobKey('batch-1', 'a', 'b:13')).not.toBe(productImportJobKey('batch-1', 'a:b', '13'));
  });
});
