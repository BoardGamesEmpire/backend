import baseConfig, { restrictedImportPaths } from '../../eslint.config.mjs';

// These specs each drive the real Prisma CLI migrator against a sandbox database
// of their own, so they may build one: the bootstrap spec (#593) and the
// database session time zone spec (#1442). Only that entry is dropped for them,
// as for the api's entry point; every other repo-wide restriction re-applies to
// them unchanged.
const migratorAllowedImportPaths = Object.entries(restrictedImportPaths)
  .filter(([key]) => key !== 'prismaCliMigrator')
  .map(([, entry]) => entry);

export default [
  ...baseConfig,
  {
    files: ['src/bootstrap/bootstrap-sequence.spec.ts', 'src/database/session-time-zone.spec.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: migratorAllowedImportPaths }],
    },
  },
];
