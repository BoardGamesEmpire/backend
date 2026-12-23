import type { ValidationOptions } from 'class-validator';
import { ValidateBy } from 'class-validator';
import {
  MAX_EVENT_PROPERTIES,
  PROPERTY_ID_PATTERN,
  PROPERTY_NAME_PATTERN,
  PROPERTY_TOKEN_PATTERN,
  REFUSED_PROPERTY_VALUE,
} from '../analytics.constants';

/**
 * Passes an analytics event's properties (#49): a plain object whose values are
 * numbers, booleans, or strings shaped like an opaque id or an enum token.
 *
 * It checks shape, not meaning. A sentence, an email address or anything else
 * with a space or punctuation is refused, but a single word such as `Sam` looks
 * the same as a token, and a phone number the same as a count. Keeping personal
 * details out of an event is up to the app, whose list of events is fixed.
 */
export function IsAnalyticsProperties(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy({ name: 'isAnalyticsProperties', validator: { validate: isAnalyticsProperties } }, options);
}

function isAnalyticsProperties(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const entries = Object.entries(value);

  return (
    entries.length <= MAX_EVENT_PROPERTIES &&
    entries.every(([name, property]) => PROPERTY_NAME_PATTERN.test(name) && isPropertyValue(property))
  );
}

function isPropertyValue(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return true;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value);
  }

  if (typeof value !== 'string' || value.toLowerCase() === REFUSED_PROPERTY_VALUE) {
    return false;
  }

  return PROPERTY_ID_PATTERN.test(value) || PROPERTY_TOKEN_PATTERN.test(value);
}
