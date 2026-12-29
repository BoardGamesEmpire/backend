import { nobody, resolveTokens } from './chat-tokens';
import { growth } from './growth.fixture';

const nestedInLabels = (length: number) => `${'<'.repeat(length / 4)}@x${'|a>'.repeat(length / 4)}`;
const nestedAsIds = (length: number) => `${'<'.repeat(length / 2)}@x${'>'.repeat(length / 2)}`;
const nestedAsTokensAre = (length: number) => `${'<'.repeat(length / 2)}@x y${'>'.repeat(length / 2)}`;

describe('resolveTokens (#1545)', () => {
  /**
   * Timed on its own, since parsing the message takes longer than resolving
   * its tokens and would hide the difference (#1797). For 16 times the length,
   * time in proportion measures about 16. A CI runner busy with other suites
   * measured up to 24, and 36 once. Read over again after each token taken
   * out, the first two measure about 90 and 120. With each `<` left open after
   * a `>` that ends no token, the third measures about 190.
   */
  it.each([
    ['tokens nested in labels', nestedInLabels, '@a'],
    ['tokens nested as ids', nestedAsIds, '@x'],
    ['what is nested as tokens are', nestedAsTokensAre, nestedAsTokensAre(16_000)],
  ])('resolves %s in time in proportion to how many there are (#1797)', (_, text, resolved) => {
    expect(resolveTokens(text(16_000), nobody)).toBe(resolved);
    expect(growth((length) => resolveTokens(text(length), nobody), 1_000, 16)).toBeLessThan(50);
  });
});
