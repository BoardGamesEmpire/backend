import baseConfig, { i18nHardcodedStringSelectors, unscopedListReadSelectors } from '../../../eslint.config.mjs';

export default [
  ...baseConfig,
  {
    // #365 guardrail — this lib's reads moved to the API edge to compose their
    // scope (#517), so a new one here that takes the caller's ceiling as its
    // answer set must fail.
    //
    // #145 guardrail — what a notification says lives in the catalog (#1608), so
    // a new hardcoded user-facing string must fail too. ONE entry for both: a
    // second `no-restricted-syntax` block would replace this one's selectors
    // rather than add to them.
    files: ['**/*.ts'],
    ignores: ['**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...i18nHardcodedStringSelectors, ...unscopedListReadSelectors],
    },
  },
  {
    ignores: ['**/out-tsc'],
  },
];
