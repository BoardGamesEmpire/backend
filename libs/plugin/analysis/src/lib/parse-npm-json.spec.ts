import { parseNpmJson } from './parse-npm-json.js';

describe('parseNpmJson (#1855)', () => {
  it('parses JSON that starts with a byte order mark, as npm does', () => {
    expect(parseNpmJson('\uFEFF{"version":"1.2.0"}')).toEqual({ version: '1.2.0' });
  });

  it('parses JSON without one', () => {
    expect(parseNpmJson('{"version":"1.2.0"}')).toEqual({ version: '1.2.0' });
  });

  it.each([
    ['a second byte order mark, which npm refuses too', '\uFEFF\uFEFF{}'],
    ['text that is not JSON', '{ "version": '],
  ])('throws a SyntaxError on %s', (_label, text) => {
    expect(() => parseNpmJson(text)).toThrow(SyntaxError);
  });
});
