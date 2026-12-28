import type { ClientRequest } from 'node:http';
import { request as httpRequest } from 'node:http';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';

interface Answer {
  readonly body: unknown;
  readonly status: number;
}

const KIB = 1024;

/** A value that, put in front of `://<host><path>`, turns the request into a sign-in. */
const NAMES_SIGN_IN = 'http://localhost/api/auth/sign-in/email?';

const credentials = JSON.stringify({ email: 'nobody@example.com', password: 'not-the-password' });

/**
 * What the api answers under `/api/auth` that better-auth has no route for
 * (#1947). `@thallesp/nestjs-better-auth` mounts a handler of its own there,
 * with no body limit and no client address of the api's writing. It answered
 * the bare base path, which the api's own mount doesn't match, and routed on
 * a URL whose path a client could write into `X-Forwarded-Proto`.
 */
describe('the base path of /api/auth (#1947)', () => {
  const { hostname, port } = new URL(requireBaseUrl(process.env));

  /**
   * Sends a request, lets `write` send its body, and resolves with the answer
   * as soon as it has arrived, whether or not the body was ended. A write the
   * server no longer reads may fail once it has answered, which is ignored.
   */
  function send(
    method: string,
    path: string,
    headers: Record<string, string> = {},
    write: (request: ClientRequest) => void = (request) => request.end(),
  ): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const request = httpRequest({ hostname, port, path, method, headers });
      let answered = false;
      request.on('error', (error) => {
        if (!answered) {
          reject(error);
        }
      });
      request.on('response', (response) => {
        answered = true;
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () => {
          request.destroy();
          // Kept as text when it isn't JSON, so a failure shows what came.
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            // Not JSON.
          }

          resolve({ status: response.statusCode ?? 0, body });
        });
        response.on('error', reject);
      });
      write(request);
    });
  }

  it.each([
    ['GET', '/api/auth'],
    ['GET', '/api/auth/'],
    ['POST', '/api/auth'],
    ['POST', '/api/auth/'],
    ['GET', '/api/auth/no-such-route'],
    ['GET', '/api/auth/reference'],
    ['GET', '/api/auth/open-api/generate-schema'],
  ])('answers %s %s 404 ROUTE_NOT_FOUND', async (method, path) => {
    expectErrorEnvelope(await send(method, path), { status: 404, code: 'ROUTE_NOT_FOUND' });
  });

  describe.each([['/api/auth'], ['/api/auth/']])('%s, with an X-Forwarded-Proto that names sign-in', (path) => {
    it('is refused without waiting for a body over the limit', async () => {
      // The body is never ended, so an answer at all shows the server didn't
      // read it whole.
      const answer = await send(
        'POST',
        path,
        { 'content-type': 'application/json', 'transfer-encoding': 'chunked', 'x-forwarded-proto': NAMES_SIGN_IN },
        (request) => {
          for (let sent = 0; sent < 70 * KIB; sent += 4 * KIB) {
            request.write('x'.repeat(4 * KIB));
          }
        },
      );

      expectErrorEnvelope(answer, { status: 404, code: 'ROUTE_NOT_FOUND' });
    }, 10_000);

    it('signs nobody in under an address of its own choosing', async () => {
      // Each attempt would count against a different address, so better-auth's
      // sign-in limit would never be reached.
      for (let attempt = 0; attempt < 4; attempt++) {
        const answer = await send(
          'POST',
          path,
          {
            'content-type': 'application/json',
            'x-bge-client-ip': `203.0.113.${attempt}`,
            'x-forwarded-proto': NAMES_SIGN_IN,
          },
          (request) => request.end(credentials),
        );

        expectErrorEnvelope(answer, { status: 404, code: 'ROUTE_NOT_FOUND' });
      }
    });
  });

  it("doesn't let X-Forwarded-Proto choose the route on a path the api does serve", async () => {
    const answer = await send('GET', '/api/auth/ok', { 'x-forwarded-proto': 'http://localhost/api/auth/nope?' });

    expect(answer).toEqual({ status: 200, body: { ok: true } });
  });
});
