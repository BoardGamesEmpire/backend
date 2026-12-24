import { t } from '@bge/i18n-core';
import type { Logger } from '@nestjs/common';
import { HttpException } from '@nestjs/common';
import { Http } from '@status/codes';
import { CodedHttpException } from './coded-http.exception';
import { RequestPathUnreadableException } from './request-path-unreadable.exception';

/**
 * An error from the `http-errors` package, which body-parser and Express raise
 * for a request they can't read. Every one carries `expose`, which is how it is
 * told apart from another library's error that only shares the status field,
 * such as better-auth's `APIError` (#527).
 */
export interface HttpError {
  /** `false` when the error's text must not reach the client. */
  readonly expose: boolean;

  readonly message: string;
  readonly statusCode: number;
}

/**
 * The answer to an `http-errors` error, with catalog copy and never the
 * error's own text (#527):
 *
 * - a body over the limit (body-parser's 413) is the coded refusal
 *   `REQUEST_TOO_LARGE`, the one `/api/auth` answers;
 * - any other request the parser or Express can't read keeps its 4xx status
 *   and is the coded refusal `REQUEST_UNREADABLE` (#1261). The error's own text
 *   goes to the log, as a warning: the request was the client's to fix. For
 *   malformed JSON that text can quote the body, so the warning names the
 *   failure and its position instead (#1895);
 * - a 404 is answered the same way but with no code, so that one for a request
 *   no route matched still becomes `ROUTE_NOT_FOUND` (#634);
 * - a 5xx, or an error marked unexposed, is logged and answered as a 500 with
 *   no code: it is the server's fault, and the client learns nothing about it.
 */
export function answerHttpError(error: HttpError, logger: Logger): HttpException {
  const status = error.statusCode;

  if (status === Http.PayloadTooLarge && error.expose) {
    return new CodedHttpException(status, 'REQUEST_TOO_LARGE', t('errors.request.too_large'), { cause: error });
  }

  if (status < Http.InternalServerError && error.expose) {
    warnUnreadable(logger, status, isBodyParseFailure(error) ? describeBodyParseFailure(error.message) : error.message);

    if (status === Http.NotFound) {
      return new HttpException(t('errors.request.unreadable'), status, { cause: error });
    }

    return new CodedHttpException(status, 'REQUEST_UNREADABLE', t('errors.request.unreadable'), { cause: error });
  }

  logger.error(error);
  return new HttpException(t('errors.request.failed'), Http.InternalServerError, { cause: error });
}

/**
 * The answer to a path Express can't decode: the coded 400, with the error's
 * own text, which quotes the path, only in the log (#1261). Where the path
 * holds what no log line may carry (`withheld`), the quoted part is left out
 * of the log too (#1548).
 */
export function answerUndecodablePath(error: URIError, logger: Logger, withheld: boolean): HttpException {
  warnUnreadable(logger, Http.BadRequest, withheld ? "Failed to decode param '[withheld]'" : error.message);
  return new RequestPathUnreadableException({ cause: error });
}

function warnUnreadable(logger: Logger, status: number, text: string): void {
  logger.warn(`Refused a request the server couldn't read (${status}): ${text}`);
}

/** body-parser's `type` for a body that isn't valid JSON. */
const BODY_PARSE_FAILED = 'entity.parse.failed';

/**
 * The position `JSON.parse` states at the end of its message. A message that
 * quotes the body ends in "is not valid JSON" instead, so the anchor keeps text
 * in the body that reads like a position from matching (#1895).
 */
const JSON_POSITION = / (?:in|after) JSON (at position \d+(?: \(line \d+ column \d+\))?)$/;

/**
 * Malformed JSON: body-parser's `SyntaxError`, whose text from `JSON.parse` can
 * quote part of the body (#1895).
 */
function isBodyParseFailure(error: HttpError): boolean {
  return error instanceof SyntaxError || ('type' in error && error.type === BODY_PARSE_FAILED);
}

/** The failure, and its position when the parser states one, with none of the body (#1895). */
function describeBodyParseFailure(message: string): string {
  const position = JSON_POSITION.exec(message)?.[1];
  const description = `the body is not valid JSON (${BODY_PARSE_FAILED})`;

  return position ? `${description} ${position}` : description;
}

/**
 * The `http-errors` error behind an `HttpException` Nest made from one. Since
 * Nest 12, Express's error handler turns a 4xx `http-errors` error, such as
 * body-parser's 413, into an `HttpException` that keeps the parser's text and
 * the error as its `cause`, before any filter sees it. Malformed JSON's is a
 * `SyntaxError` that body-parser gives the `http-errors` fields, so a plain
 * `SyntaxError` behind an exception of our own is not one (#1261).
 */
export function mappedHttpError(exception: HttpException): HttpError | undefined {
  const { cause } = exception;

  return isHttpError(cause) ? cause : undefined;
}

/**
 * A path Express can't decode, such as one holding `%FF` (#1261). Express's
 * router gives the `URIError` a `status` of 400 and none of the other
 * `http-errors` fields, so it takes a check of its own. A `URIError` without
 * that status came from our own code.
 */
export function isUndecodablePath(cause: unknown): cause is URIError {
  return cause instanceof URIError && 'status' in cause && cause.status === Http.BadRequest;
}

/**
 * A 4xx or 5xx `http-errors` error. Nest's own `isHttpError` reads any object
 * with a status and a message as one, which takes in better-auth's `APIError`
 * too: that is a server-side failure, not a request the client must fix (#527).
 */
export function isHttpError(error: unknown): error is HttpError {
  if (error === null || typeof error !== 'object') {
    return false;
  }

  return (
    'statusCode' in error &&
    typeof error.statusCode === 'number' &&
    Number.isInteger(error.statusCode) &&
    error.statusCode >= 400 &&
    error.statusCode < 600 &&
    'message' in error &&
    typeof error.message === 'string' &&
    'expose' in error &&
    typeof error.expose === 'boolean'
  );
}
