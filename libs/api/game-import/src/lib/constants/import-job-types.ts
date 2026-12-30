import { JobType } from '@bge/database';

/** The job types an import batch holds (#1576). */
export const IMPORT_JOB_TYPES = [JobType.GameImport, JobType.ProductImport] as const;
