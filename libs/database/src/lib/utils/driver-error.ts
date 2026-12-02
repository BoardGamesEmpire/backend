import { isRecord } from './is-record';

/**
 * SQLSTATE out of a driver-adapter `cause`, whichever field carries it.
 *
 * `originalCode` is the field the adapter sets for every error it forwards, so
 * it is preferred. `code` is the postgres passthrough copy, present when the
 * adapter has no mapped `kind` for an error and forwards the raw pg fields
 * alongside — a deadlock was one of those up to `@prisma/adapter-pg@7.8`.
 * Reading both means a driver release that keeps only one of them still
 * classifies. Given a whole error rather than its cause, use
 * {@link sqlStateOfError}.
 */
export function sqlStateOf(cause: unknown): string | undefined {
  if (!isRecord(cause)) {
    return undefined;
  }

  const original = cause['originalCode'];

  if (typeof original === 'string') {
    return original;
  }

  const passthrough = cause['code'];

  return typeof passthrough === 'string' ? passthrough : undefined;
}

/**
 * The driver adapter's `cause` on a database error, wherever the error
 * carries it: bare, on a `DriverAdapterError` thrown with no Prisma class
 * around it (the #398 shape, and every pg error up to Prisma 7.8), or under
 * `meta.driverAdapterError`, where Prisma keeps it for a raw statement
 * (P2010), an error it has no code for (P2039) and the errors it maps (P2002,
 * P2003, P2034).
 *
 * The bare one counts only when it names a `kind`, as every adapter cause
 * does, so another library's error whose `cause` carries a `code` isn't read
 * as a SQLSTATE (#1172).
 *
 * Prisma doesn't consider `meta`'s shape public. The e2e shape specs pin it
 * against Postgres (`apps/api-e2e/src/database/*-shape.spec.ts`).
 */
export function driverAdapterCauseOf(error: unknown): Record<string, unknown> | undefined {
  if (!isRecord(error)) {
    return undefined;
  }

  const bare = error['cause'];

  if (isRecord(bare) && typeof bare['kind'] === 'string') {
    return bare;
  }

  const meta = error['meta'];
  const driverAdapterError = isRecord(meta) ? meta['driverAdapterError'] : undefined;
  const cause = isRecord(driverAdapterError) ? driverAdapterError['cause'] : undefined;

  return isRecord(cause) ? cause : undefined;
}

/**
 * The SQLSTATE a database error carries, read off its driver adapter cause
 * ({@link driverAdapterCauseOf}), or `undefined` when it carries none. The one
 * reader for deciding what Postgres said: a deadlock, an outage, a refused
 * value, a foreign key.
 */
export function sqlStateOfError(error: unknown): string | undefined {
  return sqlStateOf(driverAdapterCauseOf(error));
}
