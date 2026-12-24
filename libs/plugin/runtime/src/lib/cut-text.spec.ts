import { cutText } from './cut-text';

describe('cutText (#1173)', () => {
  it.each([
    ['text within the length', 'abc', 'abc'],
    ['text of exactly the length', 'abcd', 'abcd'],
    ['longer text', 'abcde', 'abcd'],
    ['a pair that crosses the cut, before the pair', 'abc😀', 'abc'],
    ['a pair that ends at the cut, after the pair', 'ab😀c', 'ab😀'],
    ['text that ends with a pair, and is not cut', 'ab😀', 'ab😀'],
  ])('%s', (_case, text, expected) => {
    expect(cutText(text, 4)).toBe(expected);
  });
});
