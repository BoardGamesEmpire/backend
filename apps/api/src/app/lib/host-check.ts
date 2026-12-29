import type { I18nPath } from '@bge/i18n';
import { errorEnvelope } from '@bge/i18n';
import { createRefusalLog } from '@bge/logger';
import { Logger } from '@nestjs/common';
import { Http } from '@status/codes';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HostRule } from './host-rule';

const REFUSAL_CODE = 'HOST_NOT_ALLOWED';
const REFUSAL_MESSAGE_KEY: I18nPath = 'errors.host.not_allowed';

/** The longest a DNS name can be, and so the most of one worth logging. */
const MAX_LOGGED_NAME_LENGTH = 253;

export interface HostCheckDeps {
  readonly logger?: Pick<Logger, 'warn'>;

  /** Renders a catalog key. This runs ahead of Nest's i18n, so no request locale exists. */
  readonly render: (key: I18nPath) => string;

  readonly rule: HostRule;
}

export interface HostCheck {
  /** For engine.io, which answers `/socket.io/` ahead of Express. */
  readonly allowRequest: (
    req: IncomingMessage,
    callback: (message: string | undefined, success: boolean) => void,
  ) => void;

  /** For the Express app: REST, `/api/auth/*`, the OpenAPI routes and the web client. */
  readonly handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void;
}

/**
 * The two places a request can reach the api, answering by one rule (#977).
 *
 * Both read `req.headers.host` and never Express's `req.hostname`: `trust proxy`
 * makes that prefer `X-Forwarded-Host`, which a rebound page can set on its own
 * `fetch`.
 *
 * A refused name is logged so an operator can see which address to add, once
 * an hour and up to a cap (`createRefusalLog`).
 */
export function createHostCheck({ rule, render, logger = new Logger('HostCheck') }: HostCheckDeps): HostCheck {
  let renderedMessage: string | undefined;

  // Rendered at the first refusal, when the app is up, and then kept: the key and
  // the locale never change, and this path takes no session.
  const refusalMessage = (): string => (renderedMessage ??= render(REFUSAL_MESSAGE_KEY));

  const refusalLog = createRefusalLog({
    logger,
    refused: (name) => `Refused a request for '${name}'. If this server answers there, add it to TRUSTED_ORIGINS`,
    capReached: (max) => `Refused requests for ${max} different names. Others are not logged for up to an hour`,
  });

  const logRefusal = (host: string | undefined): void => {
    refusalLog(String(host).slice(0, MAX_LOGGED_NAME_LENGTH));
  };

  const isAllowed = (req: IncomingMessage): boolean => {
    const { host } = req.headers;
    if (rule(host)) {
      return true;
    }

    logRefusal(host);
    return false;
  };

  return {
    handler: (req, res, next) => {
      if (isAllowed(req)) {
        next();
        return;
      }

      // Written before Nest sees the request, in the api's error envelope (#1260).
      res.statusCode = Http.MisdirectedRequest;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(errorEnvelope(Http.MisdirectedRequest, refusalMessage(), { code: REFUSAL_CODE })));
    },

    // engine.io has its own refusal shape, so the code travels in the message.
    allowRequest: (req, callback) => {
      if (isAllowed(req)) {
        callback(undefined, true);
        return;
      }

      callback(`${REFUSAL_CODE}: ${refusalMessage()}`, false);
    },
  };
}
