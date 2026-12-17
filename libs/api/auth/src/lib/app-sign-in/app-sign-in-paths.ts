import { AUTH_BASE_PATH } from '../constants';

/** The app sign-in routes, as better-auth names its endpoint paths: under `/api/auth` (#1019). */
export const APP_SIGN_IN_PATHS = {
  start: '/app-sign-in/start',
  return: '/app-sign-in/return',
  token: '/app-sign-in/token',
  linkTicket: '/app-sign-in/link-ticket',
  link: '/app-sign-in/link',
} as const;

/**
 * A flow's return page, as the start route gives it to better-auth for every
 * address the callback may send the browser to (#1019). Relative, as
 * better-auth's callback then sends it.
 */
export const appSignInReturnPage = (flowId: string): string =>
  `${AUTH_BASE_PATH}${APP_SIGN_IN_PATHS.return}?flow=${flowId}`;

/**
 * The start route as a request reaches it, global prefix included. Its query
 * can carry a link ticket, which a refusal before the ticket is read leaves
 * unspent, so the query stays out of logs and traces (#1049).
 */
export const APP_SIGN_IN_START_PATH = `${AUTH_BASE_PATH}${APP_SIGN_IN_PATHS.start}`;
