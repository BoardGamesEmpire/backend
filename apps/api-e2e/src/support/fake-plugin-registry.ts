import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A plugin registry the spec controls (#1097): an HTTP server in the test
 * process, on `127.0.0.1` and a port the system picks. It serves its index at
 * `/registry/index.json` and any artifact the spec registers, and nothing else
 * (404).
 *
 * It lives in the test process rather than a container, as the fake sign-in
 * provider does: there is no image to build for a few JSON files, and each test
 * sets the index it wants straight on the object, with no control API. The api
 * reaches it only while the outbound HTTP policy allows `127.0.0.1/32`, which
 * the spec that starts it arranges and restores (loopback stays refused for
 * every other spec).
 */
export interface FakePluginRegistry {
  close(): Promise<void>;

  /** Answers the next request, of any path, with this status and no body, once. */
  failNext(status: number): void;

  /** How many requests it has received, of any path, answered or failed. */
  readonly requestCount: number;

  /**
   * What `/registry/index.json` answers from now on. A string goes out as it
   * is, so a test can serve what is not JSON (a captive portal's page); any
   * other value is written as JSON.
   */
  serve(index: unknown): void;

  /** Serves `bytes` at `path` (it starts with `/`). */
  serveArtifact(path: string, bytes: Buffer): void;

  /** Its origin, with no trailing slash. The index is at `<url>/registry/index.json`. */
  readonly url: string;
}

export const FAKE_REGISTRY_INDEX_PATH = '/registry/index.json';

export async function startFakePluginRegistry(): Promise<FakePluginRegistry> {
  let index: unknown = { registrySchemaVersion: 1, slug: 'fake', name: 'Fake registry', plugins: [] };
  let failure: number | null = null;
  let requests = 0;
  const artifacts = new Map<string, Buffer>();

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    requests += 1;

    if (failure !== null) {
      const status = failure;
      failure = null;
      response.writeHead(status).end();

      return;
    }

    const path = new URL(request.url ?? '/', 'http://registry.invalid').pathname;

    if (path === FAKE_REGISTRY_INDEX_PATH) {
      const body = typeof index === 'string' ? index : JSON.stringify(index);
      response.writeHead(200, { 'content-type': typeof index === 'string' ? 'text/html' : 'application/json' });
      response.end(body);

      return;
    }

    const artifact = artifacts.get(path);
    if (artifact !== undefined) {
      response.writeHead(200, { 'content-type': 'application/gzip', 'content-length': artifact.length });
      response.end(artifact);

      return;
    }

    response.writeHead(404).end();
  };

  const server = createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    get requestCount() {
      return requests;
    },
    serve: (next) => {
      index = next;
    },
    serveArtifact: (path, bytes) => {
      artifacts.set(path, bytes);
    },
    failNext: (status) => {
      failure = status;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}
