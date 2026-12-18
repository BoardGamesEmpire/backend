import { MediaUploadProtocol, QuotaScope } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { createId } from '@paralleldrive/cuid2';
import { readdir } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import request from 'supertest';
import { E2E_MEDIA_ROOT_VAR, requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { readMediaEnvelope } from './media-wire';

/** A 1×1 PNG, the smallest file whose size the server can read. */
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

/**
 * Multipart uploads over the real routes (#1251, #1258, #284): the file
 * streams to `<media root>/.uploads`, the form is held to the route's limits
 * as it is read, and whatever the outcome nothing is left staged and no
 * upload stays open. The media root is the harness's own (#284), so the
 * staging folder can be read here.
 */
describe('media upload (#1251)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const mediaRoot = process.env[E2E_MEDIA_ROOT_VAR];
  if (!mediaRoot) {
    throw new Error(`${E2E_MEDIA_ROOT_VAR} is not set; the e2e global setup publishes it`);
  }

  const stagingDir = join(mediaRoot, '.uploads');

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const staged = () => readdir(stagingDir);

  const openUploads = (uploaderId: string) => db.client.mediaUpload.count({ where: { uploaderId } });

  const upload = (actor: AuthenticatedActor, bytes: Buffer, contentType = 'image/png') =>
    request(baseUrl).post('/api/media').set(actor.headers).attach('file', bytes, { filename: 'cat.png', contentType });

  /**
   * A PNG upload, named `filename`, whose body stops partway through the file
   * until `finish` sends the rest. The server opens the upload, or refuses
   * it, from the part already sent, but answers only once the body is in.
   * `answer` is that reply.
   */
  const heldUpload = (actor: AuthenticatedActor, filename: string) => {
    const head = Buffer.from(
      `--BGE\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`,
    );
    const tail = Buffer.from('\r\n--BGE--\r\n');
    const client = httpRequest(`${baseUrl}/api/media`, {
      method: 'POST',
      headers: {
        ...actor.headers,
        'content-type': 'multipart/form-data; boundary=BGE',
        'content-length': String(head.length + ONE_PIXEL_PNG.length + tail.length),
      },
    });
    const answer = new Promise<{ body: unknown; status: number }>((resolve, reject) => {
      client.on('response', (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }),
        );
        response.on('error', reject);
      });
      client.on('error', reject);
    });
    client.write(Buffer.concat([head, ONE_PIXEL_PNG.subarray(0, 16)]));

    return { answer, finish: () => client.end(Buffer.concat([ONE_PIXEL_PNG.subarray(16), tail])) };
  };

  const until = async (met: () => Promise<boolean>, withinMs: number) => {
    const deadline = Date.now() + withinMs;
    while (!(await met())) {
      if (Date.now() > deadline) {
        return false;
      }

      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    return true;
  };

  it('stores a PNG as media, leaving nothing staged and no upload open (#1251)', async () => {
    const user = await actors.user();

    const response = await upload(user, ONE_PIXEL_PNG).expect(201);

    const { media } = readMediaEnvelope(response, 'POST /api/media');
    const stored = await db.client.mediaObject.findUniqueOrThrow({ where: { id: media.id } });
    expect(stored).toMatchObject({ uploaderId: user.user.id, width: 1, height: 1, mimeType: 'image/png' });
    expect(stored.sizeBytes).toBe(BigInt(ONE_PIXEL_PNG.length));
    await expect(staged()).resolves.toEqual([]);
    await expect(openUploads(user.user.id)).resolves.toBe(0);
  });

  it('refuses a form field on the upload route with 400 UPLOAD_TOO_MANY_FIELDS (#1251)', async () => {
    const user = await actors.user();

    const response = await request(baseUrl)
      .post('/api/media')
      .set(user.headers)
      .field('extra', 'x')
      .attach('file', ONE_PIXEL_PNG, { filename: 'cat.png', contentType: 'image/png' });

    expectErrorEnvelope(response, { status: 400, code: 'UPLOAD_TOO_MANY_FIELDS' });
    await expect(staged()).resolves.toEqual([]);
    await expect(openUploads(user.user.id)).resolves.toBe(0);
  });

  it('refuses a 2 KiB contribution category with 413 UPLOAD_FIELD_TOO_LARGE (#1251)', async () => {
    const user = await actors.user();

    const response = await request(baseUrl)
      .post('/api/media/contribute')
      .set(user.headers)
      .field('subjectType', 'Game')
      .field('subjectId', createId())
      .field('category', 'x'.repeat(2048))
      .attach('file', ONE_PIXEL_PNG, { filename: 'cat.png', contentType: 'image/png' });

    expectErrorEnvelope(response, { status: 413, code: 'UPLOAD_FIELD_TOO_LARGE' });
    await expect(staged()).resolves.toEqual([]);
  });

  it('refuses PDF bytes declared as a PNG with 415 UPLOAD_TYPE_MISMATCH, leaving nothing behind (#1258)', async () => {
    const user = await actors.user();

    const response = await upload(user, PDF_BYTES, 'image/png');

    expectErrorEnvelope(response, { status: 415, code: 'UPLOAD_TYPE_MISMATCH' });
    await expect(staged()).resolves.toEqual([]);
    await expect(openUploads(user.user.id)).resolves.toBe(0);
    await expect(db.client.mediaObject.count({ where: { uploaderId: user.user.id } })).resolves.toBe(0);
  });

  it('refuses a fourth upload while three are in progress with 409 UPLOAD_TOO_MANY_OPEN (#1251)', async () => {
    const user = await actors.user();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    await db.client.mediaUpload.createMany({
      data: Array.from({ length: 3 }, () => ({
        id: createId(),
        uploaderId: user.user.id,
        protocol: MediaUploadProtocol.Multipart,
        declaredBytes: 10n,
        mimeType: 'image/png',
        expiresAt,
      })),
    });

    const response = await upload(user, ONE_PIXEL_PNG);

    expectErrorEnvelope(response, { status: 409, code: 'UPLOAD_TOO_MANY_OPEN' });
    await expect(openUploads(user.user.id)).resolves.toBe(3);
    await expect(staged()).resolves.toEqual([]);
  });

  // The count of open uploads and the new row happen under one lock per
  // uploader, so two uploads racing for the last slot can't both take it.
  // Both bodies are held open, and the loser's is sent first, so the winner
  // can't finish, and free its slot, before the loser is answered (#1251).
  it('lets only one of two uploads racing for the last slot in, refusing the other with 409 UPLOAD_TOO_MANY_OPEN (#1251)', async () => {
    const user = await actors.user();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    await db.client.mediaUpload.createMany({
      data: Array.from({ length: 2 }, () => ({
        id: createId(),
        uploaderId: user.user.id,
        protocol: MediaUploadProtocol.Multipart,
        declaredBytes: 10n,
        mimeType: 'image/png',
        expiresAt,
      })),
    });

    const racers = [heldUpload(user, 'racer-0.png'), heldUpload(user, 'racer-1.png')];
    await expect(until(async () => (await openUploads(user.user.id)) === 3, 10_000)).resolves.toBe(true);
    const opened = await db.client.mediaUpload.findFirstOrThrow({
      where: { uploaderId: user.user.id, originalName: { startsWith: 'racer-' } },
    });
    const winner = opened.originalName === 'racer-0.png' ? racers[0] : racers[1];
    const loser = winner === racers[0] ? racers[1] : racers[0];

    loser.finish();
    expectErrorEnvelope(await loser.answer, { status: 409, code: 'UPLOAD_TOO_MANY_OPEN' });
    winner.finish();
    expect((await winner.answer).status).toBe(201);
    await expect(openUploads(user.user.id)).resolves.toBe(2);
    await expect(staged()).resolves.toEqual([]);
  });

  it('refuses an upload past a hard storage quota before reading it, leaving nothing staged (#1251)', async () => {
    const user = await actors.user();
    await db.client.quota.create({
      data: { scope: QuotaScope.User, scopeId: user.user.id, resource: 'storage_bytes', limit: 10n, householdId: null },
    });

    const response = await upload(user, ONE_PIXEL_PNG);

    expectErrorEnvelope(response, { status: 402, code: 'QUOTA_EXCEEDED' });
    await expect(staged()).resolves.toEqual([]);
    await expect(openUploads(user.user.id)).resolves.toBe(0);
  });

  // Review focus for #62: a client that disconnects mid-upload leaves no
  // staged file and no open upload counted against its cap.
  it('leaves no upload open and nothing staged within 1 s when the client goes away mid-body (#1251)', async () => {
    const user = await actors.user();
    const head = Buffer.from(
      '--BGE\r\nContent-Disposition: form-data; name="file"; filename="cat.png"\r\nContent-Type: image/png\r\n\r\n',
    );
    const client = httpRequest(`${baseUrl}/api/media`, {
      method: 'POST',
      headers: {
        ...user.headers,
        'content-type': 'multipart/form-data; boundary=BGE',
        'content-length': String(head.length + 1_000_000),
      },
    });
    client.on('error', () => undefined);
    client.write(Buffer.concat([head, ONE_PIXEL_PNG.subarray(0, 16)]));

    await expect(until(async () => (await openUploads(user.user.id)) === 1, 10_000)).resolves.toBe(true);
    await expect(until(async () => (await staged()).length === 1, 10_000)).resolves.toBe(true);

    client.destroy();

    await expect(
      until(async () => (await openUploads(user.user.id)) === 0 && (await staged()).length === 0, 1000),
    ).resolves.toBe(true);
  });
});
