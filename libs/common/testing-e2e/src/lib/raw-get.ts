import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { request } from 'node:http';

/** What {@link rawGet} resolves with. */
export interface RawAnswer {
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
  readonly status: number;
}

/**
 * A GET over `node:http`, for what other clients get in the way of: `fetch`
 * can't set `Host`, and supertest misreads Socket.IO's handshake answers as an
 * upgrade. Rejects if the server accepts a WebSocket upgrade, so a handshake a
 * spec expects refused can't pass unnoticed.
 */
export function rawGet(url: string, headers: OutgoingHttpHeaders = {}): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ body, headers: res.headers, status: res.statusCode ?? 0 }));
    });

    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      reject(new Error('the websocket handshake was accepted'));
    });
    req.on('error', reject);
    req.end();
  });
}
