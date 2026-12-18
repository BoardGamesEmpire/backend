import type { NextFunction, Request, Response } from 'express';
import { isTusUploadPath } from './tus-upload.route';
import type { TusUploadServer } from './tus-upload.server';

/**
 * tus protocol discovery (#62): a plain OPTIONS request on the upload route,
 * answered by tus with the protocol's version, its extensions and the largest
 * upload this server takes. It needs no session.
 *
 * It runs as Express middleware ahead of the app's CORS middleware, because
 * that middleware answers every OPTIONS request itself, and two of them run:
 * the one `main.ts` enables, and the one the better-auth module enables at
 * init. Neither can pass one route's OPTIONS on to a Nest route. A browser's
 * preflight (it carries `Access-Control-Request-Method`) is left to them, so
 * the app's CORS policy stays the one in charge of cross-origin requests.
 */
export function createTusDiscovery(tus: TusUploadServer) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== 'OPTIONS' || !isTusUploadPath(req.path) || req.headers['access-control-request-method']) {
      next();
      return;
    }

    tus.handle(req, res).catch(next);
  };
}
