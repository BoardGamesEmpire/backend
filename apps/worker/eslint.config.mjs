import baseConfig, { restrictedImportPaths } from '../../eslint.config.mjs';

// The worker bundles without tree shaking, so importing the `@bge/plugin` main
// entrypoint would carry and evaluate the whole plugin runtime (loader,
// installer, static analysis) just to run the activity retention sweep (#67).
// The worker needs only that sweep, from its own entrypoint.
const workerRestrictedImportPaths = [
  ...Object.values(restrictedImportPaths),
  {
    name: '@bge/plugin',
    message:
      'The worker must not load the whole plugin runtime (#67). Import the retention sweep from @bge/plugin/retention; anything else the worker needs gets its own entrypoint.',
  },
];

export default [
  ...baseConfig,
  {
    files: ['**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: workerRestrictedImportPaths }],
    },
  },
];
