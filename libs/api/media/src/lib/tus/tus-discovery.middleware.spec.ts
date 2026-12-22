import type { NextFunction, Request, Response } from 'express';
import { createTusDiscovery, isTusDiscovery } from './tus-discovery.middleware';
import { TUS_UPLOAD_PATH } from './tus-upload.route';
import type { TusUploadServer } from './tus-upload.server';

function requestOf(method: string, path: string, headers: Record<string, string> = {}): Request {
  return { method, path, headers } as unknown as Request;
}

describe('createTusDiscovery (#62)', () => {
  let tus: { handle: jest.Mock };
  let next: jest.Mock;
  const res = {} as Response;

  beforeEach(() => {
    tus = { handle: jest.fn().mockResolvedValue(undefined) };
    next = jest.fn();
  });

  const run = (req: Request) => createTusDiscovery(tus as unknown as TusUploadServer)(req, res, next as NextFunction);

  it.each([TUS_UPLOAD_PATH, `${TUS_UPLOAD_PATH}/upload1`])(
    'hands a plain OPTIONS request for %s to tus',
    async (path) => {
      const req = requestOf('OPTIONS', path);

      run(req);
      await new Promise(setImmediate);

      expect(tus.handle).toHaveBeenCalledWith(req, res);
      expect(next).not.toHaveBeenCalled();
    },
  );

  it("leaves a browser's CORS preflight to the app's CORS middleware", () => {
    run(requestOf('OPTIONS', TUS_UPLOAD_PATH, { 'access-control-request-method': 'PATCH' }));

    expect(tus.handle).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  it.each([
    ['another method on the route', 'POST', TUS_UPLOAD_PATH],
    ['OPTIONS on another route', 'OPTIONS', '/api/media'],
    ['OPTIONS on a route that only starts with the same letters', 'OPTIONS', `${TUS_UPLOAD_PATH}x`],
  ])('passes on %s', (_case, method, path) => {
    run(requestOf(method, path));

    expect(tus.handle).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  // The app's CORS middleware asks the same question, to pass a discovery
  // request on rather than answer it (#62).
  it('tells a discovery request from a preflight on the same route', () => {
    expect(isTusDiscovery(requestOf('OPTIONS', TUS_UPLOAD_PATH))).toBe(true);
    expect(isTusDiscovery(requestOf('OPTIONS', TUS_UPLOAD_PATH, { 'access-control-request-method': 'POST' }))).toBe(
      false,
    );
  });

  it('passes a failure to Express', async () => {
    const failure = new Error('settings unreadable');
    tus.handle.mockRejectedValue(failure);

    run(requestOf('OPTIONS', TUS_UPLOAD_PATH));
    await new Promise(setImmediate);

    expect(next).toHaveBeenCalledWith(failure);
  });
});
