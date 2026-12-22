import { EncryptionService } from '@bge/services';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * `Range` on a signed media download, over the real routes (#62).
 *
 * The media is a real 10-byte upload (it starts `%PDF-` so it stays a valid
 * upload if a file-signature check is added) and the URL is the one
 * `GET /api/media/:id/url` mints, so the signature, the stored checksum and
 * the bytes on disk are all the shipped ones.
 */
describe('signed media download ranges', () => {
  const baseUrl = requireBaseUrl(process.env);
  const PDF_BYTES = '%PDF-01234';

  /**
   * The same secret every time: the api caches the one it first reads, and the
   * sweep between tests empties the setting it came from.
   */
  const SIGNING_SECRET = 'e2e-media-signing-secret';

  let db: TestDatabase;
  let actors: Actors;
  let streamTarget: string;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  // The truncate sweep runs between tests (#255), so the upload is arranged for each one.
  beforeEach(async () => {
    await seedMediaSigningSecret();
    streamTarget = await uploadAndSign(await actors.user());
  });

  afterAll(async () => {
    await db.close();
  });

  /**
   * No seed sets the media signing secret, and a signed URL cannot be minted
   * without one. It is encrypted under the key the api resolves for itself: the
   * environment's `DATA_ENCRYPTION_KEY`, else the `test` default (`system.config.ts`).
   */
  async function seedMediaSigningSecret(): Promise<void> {
    const key = process.env['DATA_ENCRYPTION_KEY'] || 'test-secret';
    const encryption = new EncryptionService({ get: () => key } as unknown as ConstructorParameters<
      typeof EncryptionService
    >[0]);

    await db.client.systemSetting.update({
      where: { singleton: true },
      data: { mediaSigningSecret: encryption.encrypt(SIGNING_SECRET) },
    });
  }

  /** Uploads the PDF and returns the signed stream URL as a path and query on the e2e base URL. */
  async function uploadAndSign(uploader: AuthenticatedActor): Promise<string> {
    const uploaded = await request(baseUrl)
      .post('/api/media')
      .set(uploader.headers)
      .attach('file', Buffer.from(PDF_BYTES, 'utf8'), { filename: 'ten-bytes.pdf', contentType: 'application/pdf' })
      .expect(201);

    const id = (uploaded.body as { media: { id: string } }).media.id;
    const signed = await request(baseUrl).get(`/api/media/${id}/url`).set(uploader.headers).expect(200);
    const { pathname, search } = new URL((signed.body as { url: { url: string } }).url.url);

    return `${pathname}${search}`;
  }

  /** The stream route, sessionless as a signed URL is, with `headers`; the body is collected as bytes (supertest does not buffer a PDF). */
  const download = (headers: Record<string, string> = {}) =>
    request(baseUrl)
      .get(streamTarget)
      .set(headers)
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      });

  const text = (body: unknown): string => (Buffer.isBuffer(body) ? body.toString('utf8') : '');

  it('answers a request without Range with the whole file and says ranges are accepted', async () => {
    const response = await download().expect(200);

    expect(text(response.body)).toBe(PDF_BYTES);
    expect(response.headers['content-length']).toBe('10');
    expect(response.headers['accept-ranges']).toBe('bytes');
    expect(response.headers['etag']).toMatch(/^"[0-9a-f]{64}"$/);
  });

  it('answers a closed range with 206 and exactly those bytes', async () => {
    const response = await download({ Range: 'bytes=2-5' }).expect(206);

    expect(text(response.body)).toBe('DF-0');
    expect(response.headers['content-range']).toBe('bytes 2-5/10');
    expect(response.headers['content-length']).toBe('4');
    expect(response.headers['accept-ranges']).toBe('bytes');
  });

  it('answers a suffix range with the last bytes', async () => {
    const response = await download({ Range: 'bytes=-3' }).expect(206);

    expect(text(response.body)).toBe('234');
    expect(response.headers['content-range']).toBe('bytes 7-9/10');
    expect(response.headers['content-length']).toBe('3');
  });

  it('answers an open-ended range from its start to the last byte', async () => {
    const response = await download({ Range: 'bytes=8-' }).expect(206);

    expect(text(response.body)).toBe('34');
    expect(response.headers['content-range']).toBe('bytes 8-9/10');
  });

  it('answers several ranges with the whole file, which RFC 9110 allows', async () => {
    const response = await download({ Range: 'bytes=0-1,4-5' }).expect(200);

    expect(text(response.body)).toBe(PDF_BYTES);
    expect(response.headers['content-range']).toBeUndefined();
    expect(response.headers['content-length']).toBe('10');
  });

  it('refuses a range that starts past the end with 416, the size in Content-Range and its code in the envelope', async () => {
    const response = await download({ Range: 'bytes=20-' });

    expectErrorEnvelope(
      { status: response.status, body: JSON.parse(text(response.body)) },
      { status: 416, code: 'MEDIA_RANGE_NOT_SATISFIABLE' },
    );
    expect(response.headers['content-range']).toBe('bytes */10');
  });

  // Range handling is defined only for GET (RFC 9110 §14.2), and Express
  // routes HEAD to the GET handler, so HEAD describes the whole file.
  it('answers HEAD with the whole file however its Range reads', async () => {
    const response = await request(baseUrl).head(streamTarget).set({ Range: 'bytes=2-5' }).expect(200);

    expect(response.headers['content-length']).toBe('10');
    expect(response.headers['content-range']).toBeUndefined();
  });

  it('answers HEAD with a range past the end as the whole file, not 416', async () => {
    await request(baseUrl).head(streamTarget).set({ Range: 'bytes=20-' }).expect(200);
  });

  // The header lists go out whatever the `Origin`, so each test also checks that
  // the origin itself is allowed: without that a browser drops the answer. The
  // public origin is the only one a preflight allows until #1507.
  describe('from a browser on an allowed origin', () => {
    const origin = new URL(baseUrl).origin;

    it('lets a browser preflight Range and If-Range, which it must for a suffix range or a validator', async () => {
      const response = await request(baseUrl)
        .options(streamTarget)
        .set({
          Origin: origin,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'range,if-range',
        })
        .expect(204);

      expect(response.headers['access-control-allow-origin']).toBe(origin);
      const allowed = String(response.headers['access-control-allow-headers']).toLowerCase().split(',');
      expect(allowed).toEqual(expect.arrayContaining(['range', 'if-range']));
    });

    it('shows a script the entity tag and Content-Range it needs to resume', async () => {
      const response = await download({ Origin: origin, Range: 'bytes=2-5' }).expect(206);

      expect(response.headers['access-control-allow-origin']).toBe(origin);
      const exposed = String(response.headers['access-control-expose-headers']).toLowerCase().split(',');
      expect(exposed).toEqual(expect.arrayContaining(['etag', 'content-range', 'accept-ranges']));
    });
  });

  describe('If-Range', () => {
    it('answers the whole file when the validator is a stale entity tag', async () => {
      const response = await download({ Range: 'bytes=2-5', 'If-Range': '"stale"' }).expect(200);

      expect(text(response.body)).toBe(PDF_BYTES);
      expect(response.headers['content-range']).toBeUndefined();
    });

    it('answers the range when the validator is the entity tag the first answer carried', async () => {
      const first = await download().expect(200);
      const etag = String(first.headers['etag']);

      const response = await download({ Range: 'bytes=2-5', 'If-Range': etag }).expect(206);

      expect(text(response.body)).toBe('DF-0');
    });
  });
});
