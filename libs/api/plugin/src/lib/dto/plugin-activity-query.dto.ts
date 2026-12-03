import { PluginActivityCounter } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import type { PluginActivityQuery } from '@bge/plugin';
import { ApiPropertyOptional } from '@nestjs/swagger';
import type { ValidationOptions, ValidatorConstraintInterface } from 'class-validator';
import { IsEnum, isISO8601, IsOptional, registerDecorator, ValidatorConstraint } from 'class-validator';
import { PLUGIN_ACTIVITY_MAX_AGE_DAYS } from '../plugin-activity.openapi';

/**
 * A time part after the date: ISO 8601's `T`, or any whitespace, which the
 * validator also takes in its place, a tab or a line break included (#67).
 */
const TIME_PART = /[Tt\s]/;

/** A time zone ending the value: `Z`, or an offset written `+hh:mm` or `-hh:mm`. */
const ZONE_SUFFIX = /(?:[Zz]|[+-]\d{2}:\d{2})$/;

/**
 * Passes an ISO 8601 date, or a date and time with its time zone, that reads
 * as one instant (#67).
 *
 * `isISO8601` alone also passes week dates (`2026-W48`) and ordinal dates
 * (`2026-334`), which `Date` can't read, so the range would reach the reader
 * as an invalid date. Strict mode refuses a day the month doesn't have.
 *
 * A time with no zone is refused: `Date` reads it in the server's own time
 * zone, while buckets are UTC-aligned, so the range would shift with where
 * the server runs. A date alone reads as UTC midnight and is kept.
 */
@ValidatorConstraint({ name: 'isInstant', async: false })
class IsInstantConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return (
      typeof value === 'string' &&
      isISO8601(value, { strict: true }) &&
      !Number.isNaN(Date.parse(value)) &&
      (!TIME_PART.test(value) || ZONE_SUFFIX.test(value))
    );
  }
}

/** One end of an activity range: an ISO 8601 date, or a date and time with its time zone (#67). */
function IsInstant(validationOptions?: ValidationOptions): PropertyDecorator {
  return (object: object, propertyName: string | symbol): void => {
    registerDecorator({
      name: 'isInstant',
      target: object.constructor,
      propertyName: propertyName.toString(),
      options: { message: i18nValidationMessage('validation.isInstant'), ...validationOptions },
      validator: IsInstantConstraint,
    });
  };
}

/**
 * The range and counter of a plugin activity read (#67). Each end is
 * optional; the reader fills in the last 24 hours and refuses a range it
 * can't read, saying why.
 */
export class PluginActivityQueryDto {
  @ApiPropertyOptional({
    description:
      "The range's start: an ISO 8601 date (read as UTC midnight), or a date and time with its time zone, `Z` " +
      'or `±hh:mm`. A time with no zone is refused. Defaults to 24 hours before its end. At most ' +
      `${PLUGIN_ACTIVITY_MAX_AGE_DAYS} days ago, and the range spans at most ${PLUGIN_ACTIVITY_MAX_AGE_DAYS} ` +
      'days. The bucket holding it counts whole, so the first point may start a little earlier.',
    example: '2026-11-30T00:00:00Z',
  })
  @IsInstant()
  @IsOptional()
  from?: string;

  @ApiPropertyOptional({
    description:
      "The range's end: an ISO 8601 date (read as UTC midnight), or a date and time with its time zone, `Z` or " +
      '`±hh:mm`. A time with no zone is refused. Defaults to now, and may be at most a minute in the future. ' +
      'The bucket holding it counts whole, so the last point may run a little past it.',
    example: '2026-12-01T00:00:00Z',
  })
  @IsInstant()
  @IsOptional()
  to?: string;

  @ApiPropertyOptional({
    enum: PluginActivityCounter,
    enumName: 'PluginActivityCounter',
    description: 'Reads one counter only. Left out, every counter is read.',
  })
  @IsEnum(PluginActivityCounter, { message: i18nValidationMessage('validation.isEnum') })
  @IsOptional()
  counter?: PluginActivityCounter;
}

/**
 * What every activity route hands the reader (#67): the range's ends as
 * dates, each left out when the query leaves it out so the reader fills in its
 * default, and the counter as given. The validator has already passed each
 * end as one instant.
 */
export function pluginActivityQueryOf(query: PluginActivityQueryDto): PluginActivityQuery {
  return {
    from: query.from === undefined ? undefined : new Date(query.from),
    to: query.to === undefined ? undefined : new Date(query.to),
    counter: query.counter,
  };
}
