import { RequestPathUnreadableException } from '@bge/i18n';
import type { NextFunction, Request, Response } from 'express';
import { UnreadablePathMiddleware } from './unreadable-path.middleware';

describe('UnreadablePathMiddleware (#1504)', () => {
  const middleware = new UnreadablePathMiddleware();

  function run(originalUrl: string): jest.Mock {
    const next = jest.fn();

    middleware.use({ originalUrl } as Request, {} as Response, next as NextFunction);

    return next;
  }

  // The last is an absolute-form target, which a client sends to a proxy.
  it.each(['/api/events/a%00b', '/api/events/%00', '/api/events/%00?x=1', 'http://host/api/events/%00'])(
    'refuses a NUL in the path: %s (#1504)',
    (originalUrl) => {
      const next = run(originalUrl);

      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBeInstanceOf(RequestPathUnreadableException);
    },
  );

  // A NUL in the query string is not a NUL in the path. A double-encoded %2500
  // decodes once to the text "%00", not to a NUL.
  it.each(['/api/events/a%2500b', '/api/languages?name=%00', '/api/events/abc', '/api/events/%FF'])(
    'passes on a path with no NUL: %s (#1504)',
    (originalUrl) => {
      const next = run(originalUrl);

      expect(next).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith();
    },
  );
});
