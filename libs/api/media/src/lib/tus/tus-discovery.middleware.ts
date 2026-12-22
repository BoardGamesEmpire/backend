import type { NextFunction, Request, Response } from 'express';
import { isTusUploadPath } from './tus-upload.route';
import type { TusUploadServer } from './tus-upload.server';

/**
 * Whether `req` is tus protocol discovery (#62): an OPTIONS request on the
 * upload route that isn't a browser's preflight, which carries
 * `Access-Control-Request-Method`.
 */
export function isTusDiscovery(req: Request): boolean {
  return req.method === 'OPTIONS' && isTusUploadPath(req.path) && !req.headers['access-control-request-method'];
}

/**
 * Answers tus protocol discovery (#62) with the protocol's version, its
 * extensions and the largest upload this server takes. It needs no session.
 *
 * It runs as Express middleware between two CORS middlewares, each of which
 * answers an OPTIONS request itself unless told not to. The one `main.ts`
 * enables passes discovery on, with the CORS headers a page on another origin
 * needs to read the answer. The one the better-auth module enables at init
 * would not, so discovery is answered before it. A browser's preflight is left
 * to the first, so the app's CORS policy stays the one in charge.
 */
export function createTusDiscovery(tus: TusUploadServer) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!isTusDiscovery(req)) {
      next();
      return;
    }

    tus.handle(req, res).catch(next);
  };
}
