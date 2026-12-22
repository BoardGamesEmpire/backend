import type { ValidationOptions } from 'class-validator';
import { ValidateBy } from 'class-validator';

/** A time that names its offset from UTC, `Z` or `±hh:mm`, so the server's own zone never decides it. */
const HAS_OFFSET = /(Z|[+-]\d{2}:\d{2})$/;

/**
 * Passes a date and time with its offset from UTC that `Date` reads as one
 * instant (#1552).
 *
 * Strict `IsISO8601` also passes forms `Date` can't read: week dates
 * (`2026-W51-1T12:00Z`), ordinal dates (`2026-352T12:00Z`), an hour alone
 * (`2026-12-18T12Z`), a comma before the fraction and the basic format
 * (`20261218T120000Z`). Each becomes an invalid date, which compares as never
 * past and fails at the write as a 500, so they are refused here, with a
 * message naming the form that is read.
 */
export function IsInstantWithOffset(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isInstantWithOffset',
      validator: {
        validate: (value: unknown): boolean =>
          typeof value === 'string' && HAS_OFFSET.test(value) && !Number.isNaN(Date.parse(value)),
      },
    },
    options,
  );
}
