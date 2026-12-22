import { hours } from '@nestjs/throttler';

/** The most events one batch holds (#49). */
export const MAX_EVENTS_PER_BATCH = 100;

/** The most recipients one batch names. */
export const MAX_RECIPIENTS_PER_BATCH = 20;

/** Looser than today's recipient ids on purpose, so their format can change. */
export const MAX_RECIPIENT_ID_LENGTH = 64;

export const MAX_EVENT_NAME_LENGTH = 64;
export const MAX_EVENT_PROPERTIES = 20;

/** An analytics id the app made for one device. */
export const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/** Lowercase words joined by dots, such as `collection.game_added`. */
export const EVENT_NAME_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export const PROPERTY_NAME_PATTERN = /^[a-z][A-Za-z0-9]{0,63}$/;

/** A string property value that is an opaque id. */
export const PROPERTY_ID_PATTERN = /^[a-z][a-z0-9]{23,31}$/;

/** A string property value that is an enum token, in the server's PascalCase. */
export const PROPERTY_TOKEN_PATTERN = /^[A-Z][A-Za-z0-9]{0,63}$/;

/** The enum member that says nothing, lowercased. It isn't sent, in any casing. */
export const REFUSED_PROPERTY_VALUE = 'unknown';

/**
 * How many batches one user, and one network address, may send in the window.
 * The address limit is higher because a household shares one.
 */
export const ANALYTICS_USER_THROTTLE_LIMIT = 120;
export const ANALYTICS_IP_THROTTLE_LIMIT = 1200;
export const ANALYTICS_THROTTLE_TTL_MS = hours(1);
