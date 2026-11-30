import { RequestPathUnreadableException } from '@bge/i18n';
import type { NestMiddleware } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/**
 * Refuses a path holding an encoded NUL (`%00`) with 400
 * `REQUEST_PATH_UNREADABLE`, before any guard or pipe reads it (#1504, #1205).
 *
 * Postgres stores no NUL in text and refuses a query that compares one, which
 * would fail as a 500. A middleware, rather than a pipe on each route, because
 * a guard queries with a path parameter before any pipe runs:
 * `HouseholdLivenessGuard` looks the household up by `:householdId`, so a pipe
 * would arrive too late, and one on every route would be one more to forget.
 *
 * The raw text is enough. Express decodes a parameter once, so only `%00`
 * yields a NUL; `%C0%80`, the overlong form, fails to decode and is answered
 * as an unreadable path already, and `%2500` decodes to the text "%00".
 *
 * The query string and the body are left alone, because a route's own
 * validation can name the field there (#1607 has the rest). `/api/auth/*` never
 * reaches this middleware, and better-auth's router does not decode path
 * parameters, so no NUL can form there.
 *
 * Reads `originalUrl`, not `path`: a mounted layer shortens `path`.
 */
@Injectable()
export class UnreadablePathMiddleware implements NestMiddleware {
  use(req: Request, _res: Response, next: NextFunction): void {
    const [path] = req.originalUrl.split('?', 1);

    if (path.includes('%00')) {
      next(new RequestPathUnreadableException());
      return;
    }

    next();
  }
}
