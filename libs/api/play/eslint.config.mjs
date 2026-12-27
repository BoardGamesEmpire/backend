import baseConfig, { i18nHardcodedStringSelectors } from '../../../eslint.config.mjs';

export default [
  ...baseConfig,
  {
    ignores: ['**/out-tsc'],
  },
  {
    // #145 guardrail: a hardcoded user-facing string fails the build. Specs are
    // exempt, as in every lib that carries it.
    files: ['**/*.ts'],
    ignores: ['**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...i18nHardcodedStringSelectors],
    },
  },
];
