import type { Prisma } from '@bge/database';
import { isPrismaDependentRecordNotFoundError } from '@bge/database';
import { t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import type { Logger } from '@nestjs/common';
import { ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import assert from 'node:assert';

/** The 403 message a write to a date answers with, named for its action. */
export type DateWriteForbiddenKey = 'common.forbidden.update' | 'common.forbidden.remove';

/** Which date of which event a write names. */
export interface DateRef {
  eventId: string;
  occurrenceId: string;
}

/**
 * Reads a date of an event within a write's ceiling, so the caller's
 * authority is decided before any of the date's state is (#677, #1747). A
 * date outside the ceiling answers 403 (`forbiddenKey`) when it is in the
 * event, whatever its state, so a caller who may not make the change never
 * gets a 400 that tells them where the date is. A date not in the event
 * answers 404, as does one that lost a race to its removal, as one arriving
 * second would (#1064).
 */
export async function readDateWithinCeiling<S extends Prisma.EventOccurrenceSelect>(
  client: Pick<Prisma.TransactionClient, 'eventOccurrence'>,
  { eventId, occurrenceId }: DateRef,
  ceiling: Prisma.EventOccurrenceWhereInput[],
  select: S,
  forbiddenKey: DateWriteForbiddenKey,
) {
  const date = await client.eventOccurrence.findUnique({
    where: { id: occurrenceId, eventId, AND: ceiling },
    select,
  });

  if (date) {
    return date;
  }

  const present = await client.eventOccurrence.findUnique({
    where: { id: occurrenceId, eventId },
    select: { id: true },
  });
  assert(present, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));
  throw new ForbiddenException(t(forbiddenKey));
}

/**
 * Turns what a write to a date threw into what the route answers, and always
 * throws. A refusal the route is specified to produce (a status below 500) is
 * rethrown, not logged as a failure (#238). A scoped write that matched no row
 * was refused by its ceiling alone, since the checks before it passed: 403
 * (`forbiddenKey`), logged at debug. Anything else is logged as a failure,
 * with its message and stack, and rethrown.
 *
 * `label` names the write in both log lines, as a sentence start such as
 * "Updating occurrence X for event Y"; the failure line reads "Error updating
 * occurrence X for event Y".
 */
export function rethrowDateWriteFailure(
  logger: Pick<Logger, 'debug' | 'error'>,
  error: unknown,
  label: string,
  forbiddenKey: DateWriteForbiddenKey,
): never {
  if (error instanceof HttpException && error.getStatus() < 500) {
    throw error;
  }

  if (isPrismaDependentRecordNotFoundError(error)) {
    logger.debug(`${label}: the scoped write matched no row`);
    throw new ForbiddenException(t(forbiddenKey));
  }

  logFailure(logger, `Error ${label.charAt(0).toLowerCase()}${label.slice(1)}`, error);
  throw error;
}
