import type { PrismaClient } from '@bge/database';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import Keyv from 'keyv';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { authFactory } from './auth-factory';
import { createAuthNodeHandler } from './auth-node-handler';
import type { AuthRequestHandler } from './auth-request-handler';
import { createAuthRequestHandler } from './auth-request-handler';
import { AUTH_CLIENT_IP_HEADER } from './constants';
import { memoryAuthStorage } from './memory-auth-storage.fixture';

/** The limit the adapter is built with here, small enough to cross in a few chunks. */
const LIMIT = 1024;

/** Where the api is configured to be reached, which every request's URL is built on (#1947). */
const ORIGIN = 'http://localhost:33333';

// Our own answer, in the api's error envelope (#1260).
const tooLarge = {
  statusCode: 413,
  error: 'Payload Too Large',
  code: 'REQUEST_TOO_LARGE',
  message: 'errors.request.too_large',
};

interface Answer {
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
  readonly status: number;
}

/**
 * `/api/auth/*` served through the adapter over a real socket (#1057), so a
 * body arrives as a client sends it: declared up front, or chunk by chunk.
 * Messages render as their catalog keys.
 */
describe('createAuthNodeHandler', () => {
  let server: Server;
  let port: number;

  /** `alreadySet` stands for what the api's own handlers set ahead of this one, as CORS does. */
  async function serve(handler: AuthRequestHandler, alreadySet: Record<string, string> = {}): Promise<void> {
    const listener = createAuthNodeHandler(handler, { maxBodyBytes: LIMIT, origin: ORIGIN, render: (key) => key });
    server = createServer((request, response) => {
      for (const [name, value] of Object.entries(alreadySet)) {
        response.setHeader(name, value);
      }

      return listener(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  }

  afterEach(async () => {
    jest.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  /**
   * Sends a request, lets `write` send its body, and resolves with the answer
   * as soon as it has arrived, whether or not the body was ended. A write the
   * server no longer reads may fail once it has answered, which is ignored.
   */
  function send(
    method: string,
    headers: Record<string, string | number>,
    write: (request: ReturnType<typeof httpRequest>) => void,
    { failOnError = false }: { failOnError?: boolean } = {},
  ): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, method, path: '/api/auth/sign-in/email', headers });
      request.on('error', failOnError ? reject : () => undefined);
      request.on('response', (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (body += chunk));
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body });
          request.destroy();
        });
        response.on('error', reject);
      });
      write(request);
    });
  }

  /** Writes `total` bytes of JSON-ish filler in `size`-byte chunks. */
  function writeChunks(request: ReturnType<typeof httpRequest>, total: number, size: number): void {
    for (let sent = 0; sent < total; sent += size) {
      request.write('x'.repeat(Math.min(size, total - sent)));
    }
  }

  it('refuses a body that declares more than the limit, unread and without calling the route (#1057)', async () => {
    const handler = jest.fn<Promise<Response>, [Request]>();
    await serve(handler);

    const answer = await send('POST', { 'content-type': 'application/json', 'content-length': 10_000_000 }, (request) =>
      request.flushHeaders(),
    );

    expect(answer.status).toBe(413);
    expect(JSON.parse(answer.body)).toEqual(tooLarge);
    expect(answer.headers['content-type']).toMatch(/^application\/json/);
    expect(handler).not.toHaveBeenCalled();
  });

  it('keeps the connection for a body declaring more than the limit, so a client sending all of it reads the refusal (#1057)', async () => {
    // Closed, the server would reset a connection the client is still
    // writing to, and the reset can throw the refusal away unread.
    await serve(jest.fn<Promise<Response>, [Request]>());
    const total = 4 * 1024 * 1024;

    const answer = await send(
      'POST',
      { 'content-type': 'application/json', 'content-length': total },
      (request) => {
        writeChunks(request, total, 64 * 1024);
        request.end();
      },
      { failOnError: true },
    );

    expect(answer.status).toBe(413);
    expect(answer.headers.connection).not.toBe('close');
    expect(JSON.parse(answer.body)).toEqual(tooLarge);
  });

  it('refuses a chunked body as it grows past the limit, before it ends (#1057)', async () => {
    const read = jest.fn();
    await serve(async (request) => {
      read(await request.text());
      return new Response('read');
    });

    // The body is never ended, so an answer at all shows the adapter didn't
    // wait for the rest of it.
    const answer = await send(
      'POST',
      { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      (request) => writeChunks(request, LIMIT + 512, 256),
    );

    expect(answer.status).toBe(413);
    expect(JSON.parse(answer.body)).toEqual(tooLarge);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses a cut-off body even when the route catches the failed read itself (#1057)', async () => {
    // As app sign-in's token route can: it reads the body itself and answers
    // a body it can't read 400.
    const failedRead = jest.fn();
    await serve(async (request) => {
      try {
        await request.text();
      } catch {
        failedRead();
        return Response.json({ code: 'BAD_REQUEST' }, { status: 400 });
      }

      return new Response('read');
    });

    const answer = await send(
      'POST',
      { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      (request) => writeChunks(request, LIMIT + 512, 256),
    );

    expect(failedRead).toHaveBeenCalled();
    expect(answer.status).toBe(413);
    expect(JSON.parse(answer.body)).toEqual(tooLarge);
  });

  it.each<[string, Record<string, string | number>]>([
    ['declared', { 'content-length': LIMIT }],
    ['chunked', { 'transfer-encoding': 'chunked' }],
  ])('passes a %s body of exactly the limit to the route whole (#1057)', async (_, framing) => {
    await serve(async (request) => new Response(String((await request.arrayBuffer()).byteLength)));

    const answer = await send('POST', { 'content-type': 'application/json', ...framing }, (request) => {
      writeChunks(request, LIMIT, 256);
      request.end();
    });

    expect(answer.status).toBe(200);
    expect(answer.body).toBe(String(LIMIT));
  });

  it.each<[string, string, Record<string, string>]>([
    ['a GET', 'GET', { 'content-type': 'application/json' }],
    ['a POST with no content-type', 'POST', {}],
  ])("passes the route's answer for %s through, whatever size its unread body (#1057)", async (_, method, headers) => {
    // better-call reads neither body, so the route has already answered,
    // perhaps having used a token or cleared a session; a 413 saying nothing
    // was changed would be false, and would drop its cookies. The route takes
    // a moment, as one doing database work would, so the body arrives first.
    await serve(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const answered = new Headers();
      answered.append('set-cookie', 'bge.session_token=; Max-Age=0; Path=/');
      return new Response('done', { status: 200, headers: answered });
    });

    const answer = await send(method, { 'transfer-encoding': 'chunked', ...headers }, (request) => {
      writeChunks(request, LIMIT * 4, 256);
      request.end();
    });

    expect(answer.status).toBe(200);
    expect(answer.body).toBe('done');
    expect(answer.headers['set-cookie']).toEqual(['bge.session_token=; Max-Age=0; Path=/']);
  });

  it('keeps the answer of a route that answered before reading a body that then grew past the limit (#1057)', async () => {
    // As better-auth's router does for an unknown path: it answers 404 before
    // it reads the body. The body is sent only once the route has answered,
    // so the adapter has already checked the count when the bytes arrive.
    let answered!: () => void;
    const routeAnswered = new Promise<void>((resolve) => (answered = resolve));
    await serve(async () => {
      answered();
      return new Response(null, { status: 404 });
    });

    const answer = await send(
      'POST',
      { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      (request) => {
        request.flushHeaders();
        void routeAnswered.then(() => request.end('x'.repeat(LIMIT * 4)));
      },
    );

    expect(answer.status).toBe(404);
  });

  describe('a route that answers before it reads the body (#1197)', () => {
    const CLIENT_IP = '198.51.100.9';

    /** better-auth itself, its limiter on, which it otherwise is only in production. */
    async function betterAuth(): Promise<AuthRequestHandler> {
      const config = new ConfigService({
        auth: {
          url: ORIGIN,
          secret: 'a-unit-test-secret-of-at-least-32-characters',
          trustedOrigins: [],
          useEmailPasswordAuth: true,
        },
      });
      const auth = authFactory({} as PrismaClient, config, memoryAuthStorage(new Keyv({ throwOnErrors: true })), {
        emit: () => true,
      } as unknown as EventEmitter2);
      (await auth.$context).rateLimit.enabled = true;

      return auth.handler;
    }

    /** Uses up the three sign-ins the limiter allows in ten seconds, each refused for its empty body. */
    async function useUpSignIns(handler: AuthRequestHandler): Promise<void> {
      for (let attempt = 0; attempt < 3; attempt++) {
        await handler(
          new Request(`${ORIGIN}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', [AUTH_CLIENT_IP_HEADER]: CLIENT_IP },
            body: '{}',
          }),
        );
      }
    }

    it.each<[string, number, string, (handler: AuthRequestHandler) => Promise<void>]>([
      ["better-auth's 404 for an unknown path", 404, '/api/auth/no-such-route', async () => undefined],
      ["the limiter's 429", 429, '/api/auth/sign-in/email', useUpSignIns],
    ])(
      'reads and drops the rest after %s, so the connection serves the next request',
      async (_, status, path, arrange) => {
        // better-call queues the first chunk and pauses the request, which
        // nothing then reads: the rest of the body stayed on the socket, and the
        // next request behind it.
        const handler = await betterAuth();
        await arrange(handler);
        await serve(handler);

        const socket = connect(port, '127.0.0.1');
        let received = '';
        const answers = () => [...received.matchAll(/HTTP\/1\.1 (\d{3})/g)].map(([, code]) => Number(code));
        const answered = (count: number) =>
          new Promise<void>((resolve) => {
            const check = () => {
              if (answers().length >= count) {
                socket.off('data', check);
                resolve();
              }
            };

            socket.on('data', check);
            check();
          });
        const chunk = (size: number) => `${size.toString(16)}\r\n${'x'.repeat(size)}\r\n`;
        socket.on('data', (data) => (received += data.toString()));

        try {
          socket.write(
            `POST ${path} HTTP/1.1\r\nHost: x\r\n${AUTH_CLIENT_IP_HEADER}: ${CLIENT_IP}\r\n` +
              `Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${chunk(256)}`,
          );
          await answered(1);
          // Far more than the socket and stream buffers hold between them.
          socket.write(`${chunk(8 * 1024 * 1024)}0\r\n\r\nGET /api/auth/ok HTTP/1.1\r\nHost: x\r\n\r\n`);
          await answered(2);
        } finally {
          socket.destroy();
        }

        expect(answers()).toEqual([status, 200]);
      },
    );
  });

  it.each<[string, Record<string, string>]>([
    ['X-Forwarded-Proto', { 'x-forwarded-proto': 'http://localhost/api/auth/sign-up/email?' }],
    ['Host', { host: 'localhost/api/auth/sign-up/email?' }],
    ['X-Forwarded-Proto that is no scheme', { 'x-forwarded-proto': 'not a scheme' }],
    ['X-Forwarded-Proto listing one entry per proxy', { 'x-forwarded-proto': 'https, http' }],
  ])('builds the URL on the configured address, whatever the client writes in its %s (#1947)', async (_, headers) => {
    // better-auth routes on this URL's path, so a header that wrote the path
    // would have it run a route other than the one Express matched.
    await serve(async (request) => new Response(request.url));

    const answer = await send('GET', headers, (request) => request.end());

    expect(answer.status).toBe(200);
    expect(answer.body).toBe(`${ORIGIN}/api/auth/sign-in/email`);
  });

  it("answers a request better-auth can't be handed 400 with a code, where Express answered an uncoded 500", async () => {
    const handler = jest.fn<Promise<Response>, [Request]>();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await serve(handler);

    const answer = await send('TRACE', {}, (request) => request.end());

    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body)).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      code: 'BAD_REQUEST',
      message: 'errors.auth.bad_request',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("doesn't log a cut-off body as a fault, through the api's handler (#1057)", async () => {
    // better-auth's parser fails on the cut-off read and rethrows to the
    // handler, which would log it at error level for anyone to set off.
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await serve(
      createAuthRequestHandler(
        async (request) => {
          await request.json();
          return new Response('read');
        },
        { render: (key) => key },
      ),
    );

    const answer = await send(
      'POST',
      { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      (request) => writeChunks(request, LIMIT + 512, 256),
    );

    expect(answer.status).toBe(413);
    expect(logged).not.toHaveBeenCalled();
  });

  it('passes a GET through with its headers and set-cookies (#1057)', async () => {
    await serve(async (request) => {
      const headers = new Headers({ 'x-seen-path': new URL(request.url).pathname });
      headers.append('set-cookie', 'first=1; Path=/');
      headers.append('set-cookie', 'second=2; Path=/; HttpOnly');
      return new Response('ok', { status: 200, headers });
    });

    const answer = await send('GET', {}, (request) => request.end());

    expect(answer.status).toBe(200);
    expect(answer.body).toBe('ok');
    expect(answer.headers['x-seen-path']).toBe('/api/auth/sign-in/email');
    expect(answer.headers['set-cookie']).toEqual(['first=1; Path=/', 'second=2; Path=/; HttpOnly']);
  });

  // better-auth's bearer plugin names its token header on an answer that
  // starts a session, and better-call replaces a header already set.
  it('adds the headers an answer exposes to the ones CORS already exposed, naming each once (#1507, #202)', async () => {
    await serve(
      async () => new Response('ok', { headers: { 'access-control-expose-headers': 'set-auth-token, date' } }),
      { 'Access-Control-Expose-Headers': 'Date,Retry-After' },
    );

    const answer = await send('GET', {}, (request) => request.end());

    expect(answer.headers['access-control-expose-headers']).toBe('Date, Retry-After, set-auth-token');
  });

  it.each<[string, Record<string, string>, Record<string, string>, string | undefined]>([
    ['only CORS exposed', { 'Access-Control-Expose-Headers': 'Date' }, {}, 'Date'],
    ['only the answer exposes', {}, { 'access-control-expose-headers': 'set-auth-token' }, 'set-auth-token'],
    ['neither exposed any', {}, {}, undefined],
  ])('keeps the exposed headers as they are when %s (#1507)', async (_, already, answered, expected) => {
    await serve(async () => new Response('ok', { headers: answered }), already);

    const answer = await send('GET', {}, (request) => request.end());

    expect(answer.headers['access-control-expose-headers']).toBe(expected);
  });
});
