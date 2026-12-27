import type { DatabaseService } from '@bge/database';
import { MediaUploadProtocol, QuotaScope, Reach, ResourceType } from '@bge/database';
import { ServiceAccountService } from '@bge/services';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { createId } from '@paralleldrive/cuid2';
import { chmod, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import request from 'supertest';
import { answerOnceActorIsDeleted } from '../support/actor-deleted';
import { mintApiKey } from '../support/api-key';
import { E2E_MEDIA_ROOT_VAR, requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/** A 1×1 PNG, the smallest file whose size the server can read. */
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const SIZE = 300_000;
const FIRST_PART = 100_000;

/**
 * A PNG of {@link SIZE} bytes: the pixel, then zeros. The signature and the
 * dimensions are read from the head, so the padding is never looked at.
 */
const LARGE_PNG = Buffer.concat([ONE_PIXEL_PNG, Buffer.alloc(SIZE - ONE_PIXEL_PNG.length)]);

const HOUR_MS = 60 * 60 * 1000;
const ROUTE = '/api/media-uploads';

const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');
const PNG_METADATA = `filename ${b64('big.png')},filetype ${b64('image/png')}`;

/**
 * The uploader's lock, as `MediaUploadService.lockUploaderWithin` takes it.
 * Were the key to change there, the finish wouldn't wait for this one, and the
 * test that holds it would say so.
 */
const uploaderLock = (uploaderId: string) => ({
  sql: 'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))',
  params: [`media-upload:${uploaderId}`],
});

/**
 * Resumable uploads over tus 1.0, through the real route with raw HTTP (#62).
 * Each upload is a row and a staged file under `<media root>/.uploads`, as a
 * multipart upload is; the media root is the harness's own (#284), so the
 * staging folder can be read here. The worker's sweep is not part of this.
 */
describe('media upload over tus (#62)', () => {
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

  // The isolation setup resets the database before each test, which leaves
  // the files of uploads a test kept open behind. The suites run one at a
  // time, so emptying the staging folder keeps them from the next test, and
  // from the multipart suite, which expects it empty.
  afterEach(async () => {
    for (const entry of await staged()) {
      await rm(join(stagingDir, entry), { force: true });
    }
  });

  const staged = () => readdir(stagingDir);

  const openUploads = (uploaderId: string) => db.client.mediaUpload.count({ where: { uploaderId } });

  const tusHeaders = (actor?: AuthenticatedActor) => ({ ...actor?.headers, 'Tus-Resumable': '1.0.0' });

  const create = (actor: AuthenticatedActor, length: number, metadata = PNG_METADATA) =>
    request(baseUrl)
      .post(ROUTE)
      .set(tusHeaders(actor))
      .set('Upload-Length', String(length))
      .set('Upload-Metadata', metadata);

  const patch = (actor: AuthenticatedActor | undefined, location: string, offset: number, bytes: Buffer) =>
    request(baseUrl)
      .patch(location)
      .set(tusHeaders(actor))
      .set('Upload-Offset', String(offset))
      .set('Content-Type', 'application/offset+octet-stream')
      .send(bytes);

  const head = (actor: AuthenticatedActor, location: string) => request(baseUrl).head(location).set(tusHeaders(actor));

  /** Opens an upload of {@link LARGE_PNG} and answers where it lives. */
  const started = async (actor: AuthenticatedActor, metadata = PNG_METADATA): Promise<string> => {
    const response = await create(actor, SIZE, metadata).expect(201);

    return response.headers['location'];
  };

  const idOf = (location: string) => location.slice(location.lastIndexOf('/') + 1);

  it('takes a file in two parts, then serves it as media, leaving no upload and nothing staged (#62)', async () => {
    const user = await actors.user();

    const createdAt = Date.now();
    const created = await create(user, SIZE).expect(201);
    const location: string = created.headers['location'];
    expect(location).toMatch(new RegExp(`^${ROUTE}/[a-z0-9]+$`));
    const expires = Date.parse(created.headers['upload-expires']);
    expect(Math.abs(expires - (createdAt + 24 * HOUR_MS))).toBeLessThan(5 * 60 * 1000);

    const first = await patch(user, location, 0, LARGE_PNG.subarray(0, FIRST_PART));
    expect(first.status).toBe(204);
    expect(first.headers['upload-offset']).toBe(String(FIRST_PART));

    const status = await head(user, location);
    expect(status.status).toBe(200);
    expect(status.headers['upload-offset']).toBe(String(FIRST_PART));
    expect(status.headers['upload-length']).toBe(String(SIZE));

    const misplaced = await patch(user, location, FIRST_PART - 10, LARGE_PNG.subarray(FIRST_PART - 10));
    expectErrorEnvelope(misplaced, { status: 409, code: 'UPLOAD_OFFSET_MISMATCH' });

    const last = await patch(user, location, FIRST_PART, LARGE_PNG.subarray(FIRST_PART));
    expect(last.status).toBe(200);
    const mediaId: string = last.body.media.id;
    expect(last.body).not.toHaveProperty('contribution');

    const stored = await db.client.mediaObject.findUniqueOrThrow({ where: { id: mediaId } });
    expect(stored).toMatchObject({ uploaderId: user.user.id, width: 1, height: 1, mimeType: 'image/png' });
    expect(stored.sizeBytes).toBe(BigInt(SIZE));
    await expect(openUploads(user.user.id)).resolves.toBe(0);
    await expect(staged()).resolves.toEqual([]);

    // The local-disk storage driver keeps an object at its key under the root.
    const bytes = await readFile(resolve(mediaRoot, stored.driverKey));
    expect(bytes.equals(LARGE_PNG)).toBe(true);
  });

  it("answers 404 to another user's HEAD or PATCH on an upload, which tells them nothing (#62)", async () => {
    const [user, other] = await Promise.all([actors.user(), actors.user()]);
    const location = await started(user);

    const status = await head(other, location);
    expect(status.status).toBe(404);
    expectErrorEnvelope(await patch(other, location, 0, LARGE_PNG.subarray(0, 10)), {
      status: 404,
      code: 'UPLOAD_NOT_FOUND',
    });

    // The upload is untouched: still open, nothing written to it.
    const own = await head(user, location);
    expect(own.headers['upload-offset']).toBe('0');
  });

  it('refuses a PATCH without a session with 401, never reaching the upload (#62)', async () => {
    const user = await actors.user();
    const location = await started(user);

    const response = await patch(undefined, location, 0, LARGE_PNG.subarray(0, 10));

    expectErrorEnvelope(response, { status: 401, code: 'UNAUTHORIZED' });
    expect((await head(user, location)).headers['upload-offset']).toBe('0');
  });

  // The finish stores the bytes, then waits here for the uploader's lock, and
  // the media it saves next names an uploader who has gone (#1824).
  it("answers 401 ACCOUNT_DELETED when the uploader's account is deleted while the upload finishes, and keeps nothing (#1824)", async () => {
    const user = await actors.user();
    const location = await started(user);
    const storedPath = resolve(mediaRoot, `users/${user.user.id}/${idOf(location)}`);

    const response = await answerOnceActorIsDeleted({
      lock: uploaderLock(user.user.id),
      send: () => patch(user, location, 0, LARGE_PNG),
      userId: user.user.id,
    });

    expectErrorEnvelope(response, { status: 401, code: 'ACCOUNT_DELETED' });
    await expect(
      Promise.all([db.client.mediaObject.count({ where: { id: idOf(location) } }), openUploads(user.user.id)]),
    ).resolves.toEqual([0, 0]);
    await expect(staged()).resolves.toEqual([]);
    await expect(stat(storedPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // A key acts as its owner, so the upload is its own too. Only the key's own
  // permissions keep it from changing or cancelling what the owner sends.
  it("refuses to let an API key that may not create media read, continue or cancel its owner's upload (#62)", async () => {
    const user = await actors.user();
    const location = await started(user);
    const key = await mintApiKey(baseUrl, db.client, user, {
      slugs: ['read:media_object:own'],
      resourceType: ResourceType.MediaObject,
    });
    const headers = { ...key.headers, 'Tus-Resumable': '1.0.0' };

    const status = await request(baseUrl).head(location).set(headers);
    const part = await request(baseUrl)
      .patch(location)
      .set(headers)
      .set('Upload-Offset', '0')
      .set('Content-Type', 'application/offset+octet-stream')
      .send(LARGE_PNG.subarray(0, 10));
    const cancel = await request(baseUrl).delete(location).set(headers);

    expect([status.status, part.status, cancel.status]).toEqual([403, 403, 403]);
    // Untouched, and still the owner's to finish.
    expect((await head(user, location)).headers['upload-offset']).toBe('0');
    expect((await patch(user, location, 0, LARGE_PNG)).status).toBe(200);
  });

  it("lets an API key that may create media continue its owner's upload (#62)", async () => {
    const user = await actors.user();
    const location = await started(user);
    const key = await mintApiKey(baseUrl, db.client, user, {
      slugs: ['create:media_object'],
      resourceType: ResourceType.MediaObject,
    });

    const part = await request(baseUrl)
      .patch(location)
      .set({ ...key.headers, 'Tus-Resumable': '1.0.0' })
      .set('Upload-Offset', '0')
      .set('Content-Type', 'application/offset+octet-stream')
      .send(LARGE_PNG.subarray(0, FIRST_PART));

    expect(part.status).toBe(204);
    expect(part.headers['upload-offset']).toBe(String(FIRST_PART));
  });

  it('answers 404 for an upload whose idle window has passed, before the sweep removes it (#62)', async () => {
    const user = await actors.user();
    const location = await started(user);
    await db.client.mediaUpload.update({
      where: { id: idOf(location) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    expect((await head(user, location)).status).toBe(404);
    expectErrorEnvelope(await patch(user, location, 0, LARGE_PNG.subarray(0, 10)), {
      status: 404,
      code: 'UPLOAD_NOT_FOUND',
    });
  });

  it('refuses a fourth upload while three are in progress with 409 UPLOAD_TOO_MANY_OPEN (#62)', async () => {
    const user = await actors.user();
    const expiresAt = new Date(Date.now() + HOUR_MS);
    await db.client.mediaUpload.createMany({
      data: Array.from({ length: 3 }, () => ({
        id: createId(),
        uploaderId: user.user.id,
        protocol: MediaUploadProtocol.Tus,
        declaredBytes: 10n,
        mimeType: 'image/png',
        expiresAt,
      })),
    });

    const response = await create(user, SIZE);

    expectErrorEnvelope(response, { status: 409, code: 'UPLOAD_TOO_MANY_OPEN' });
    await expect(openUploads(user.user.id)).resolves.toBe(3);
    await expect(staged()).resolves.toEqual([]);
  });

  it('refuses an upload whose size, with the uploads in progress, passes a hard quota, opening nothing (#62)', async () => {
    const user = await actors.user();
    await db.client.quota.create({
      data: {
        scope: QuotaScope.User,
        scopeId: user.user.id,
        resource: 'storage_bytes',
        limit: 500_000n,
        householdId: null,
      },
    });
    await started(user);

    const response = await create(user, SIZE);

    expectErrorEnvelope(response, { status: 402, code: 'QUOTA_EXCEEDED' });
    await expect(openUploads(user.user.id)).resolves.toBe(1);
    await expect(staged()).resolves.toHaveLength(1);
  });

  // Review focus for #62: the last part of an upload refused at finalize
  // leaves no resumable ghost behind.
  it('refuses the last part when the hard quota fell meanwhile, dropping the upload so a later HEAD answers 404 (#62)', async () => {
    const user = await actors.user();
    const location = await started(user);
    expect((await patch(user, location, 0, LARGE_PNG.subarray(0, FIRST_PART))).status).toBe(204);
    await db.client.quota.create({
      data: { scope: QuotaScope.User, scopeId: user.user.id, resource: 'storage_bytes', limit: 10n, householdId: null },
    });

    const last = await patch(user, location, FIRST_PART, LARGE_PNG.subarray(FIRST_PART));

    expectErrorEnvelope(last, { status: 402, code: 'QUOTA_EXCEEDED' });
    await expect(staged()).resolves.toEqual([]);
    await expect(openUploads(user.user.id)).resolves.toBe(0);
    expect((await head(user, location)).status).toBe(404);
    await expect(db.client.mediaObject.count({ where: { uploaderId: user.user.id } })).resolves.toBe(0);
  });

  it('contributes the finished media to the game the upload named (#62)', async () => {
    const user = await actors.user();
    const game = await db.client.game.create({
      data: { title: `e2e game ${createId().slice(0, 8)}`, reach: Reach.Public, createdById: user.user.id },
      select: { id: true },
    });
    // An auto-approved contribution hands the media to the service account.
    await new ServiceAccountService(db.client as unknown as DatabaseService).resolveOrEnsure();
    const location = await started(
      user,
      `${PNG_METADATA},contributeSubjectType ${b64('Game')},contributeSubjectId ${b64(game.id)}`,
    );

    const last = await patch(user, location, 0, LARGE_PNG);

    expect(last.status).toBe(200);
    expect(last.body.contribution).toMatchObject({ subjectType: 'Game', subjectId: game.id });
    expect(last.body.contribution.mediaObjectId).toBe(last.body.media.id);
  });

  // A finishing PATCH would be refused at finalize, which drops the upload, so
  // the key has to be stopped before it reaches the upload at all.
  it("refuses to let an API key that may only create media reach its owner's contribution (#62)", async () => {
    const user = await actors.user();
    const game = await db.client.game.create({
      data: { title: `e2e game ${createId().slice(0, 8)}`, reach: Reach.Public, createdById: user.user.id },
      select: { id: true },
    });
    const location = await started(
      user,
      `${PNG_METADATA},contributeSubjectType ${b64('Game')},contributeSubjectId ${b64(game.id)}`,
    );
    const key = await mintApiKey(baseUrl, db.client, user, {
      slugs: ['create:media_object'],
      resourceType: ResourceType.MediaObject,
    });
    const headers = { ...key.headers, 'Tus-Resumable': '1.0.0' };

    const status = await request(baseUrl).head(location).set(headers);
    const whole = await request(baseUrl)
      .patch(location)
      .set(headers)
      .set('Upload-Offset', '0')
      .set('Content-Type', 'application/offset+octet-stream')
      .send(LARGE_PNG);
    const cancel = await request(baseUrl).delete(location).set(headers);

    expect(status.status).toBe(403);
    expectErrorEnvelope(whole, { status: 403, code: 'UPLOAD_FORBIDDEN' });
    expectErrorEnvelope(cancel, { status: 403, code: 'UPLOAD_FORBIDDEN' });
    // Untouched, and still the owner's to go on with.
    expect((await head(user, location)).headers['upload-offset']).toBe('0');
  });

  // Refused when the upload opens, not once every byte has arrived. A
  // missing game answers as one the user can't see does, 403 (#62).
  it('refuses an upload that contributes to a game that does not exist before any byte is sent (#62)', async () => {
    const user = await actors.user();

    const response = await create(
      user,
      SIZE,
      `${PNG_METADATA},contributeSubjectType ${b64('Game')},contributeSubjectId ${b64(createId())}`,
    );

    expect(response.status).toBe(403);
    await expect(openUploads(user.user.id)).resolves.toBe(0);
    await expect(staged()).resolves.toEqual([]);
  });

  it('cancels an upload on DELETE, leaving no upload and nothing staged (#62)', async () => {
    const user = await actors.user();
    const location = await started(user);
    expect((await patch(user, location, 0, LARGE_PNG.subarray(0, FIRST_PART))).status).toBe(204);

    const response = await request(baseUrl).delete(location).set(tusHeaders(user));

    expect(response.status).toBe(204);
    await expect(openUploads(user.user.id)).resolves.toBe(0);
    await expect(staged()).resolves.toEqual([]);
  });

  it('answers a file sent whole with its creation with 201, Location and the media (#62)', async () => {
    const user = await actors.user();

    const response = await create(user, ONE_PIXEL_PNG.length)
      .set('Content-Type', 'application/offset+octet-stream')
      .send(ONE_PIXEL_PNG);

    expect(response.status).toBe(201);
    expect(response.headers['location']).toMatch(new RegExp(`^${ROUTE}/[a-z0-9]+$`));
    const stored = await db.client.mediaObject.findUniqueOrThrow({ where: { id: response.body.media.id } });
    expect(stored.sizeBytes).toBe(BigInt(ONE_PIXEL_PNG.length));
    await expect(openUploads(user.user.id)).resolves.toBe(0);
  });

  // The case tus exists for: the connection drops in the middle of a part,
  // the client asks how much arrived, and sends the rest from there (#62).
  // The bytes are watched on disk, not through HEAD: a HEAD takes the
  // upload's lock, which would end the part from the server's side instead.
  it('resumes from the offset HEAD reports after the client drops mid-part, then finishes (#62)', async () => {
    const user = await actors.user();
    const location = await started(user);
    const stagedFile = join(stagingDir, idOf(location));
    const cut = httpRequest(`${baseUrl}${location}`, {
      method: 'PATCH',
      headers: {
        ...tusHeaders(user),
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
        'Content-Length': String(SIZE),
      },
    });
    const answered = new Promise<boolean>((resolve) => {
      cut.on('response', () => resolve(true));
      cut.on('error', () => resolve(false));
      cut.on('close', () => resolve(false));
    });
    cut.write(LARGE_PNG.subarray(0, FIRST_PART));

    const deadline = Date.now() + 10_000;
    while ((await stat(stagedFile)).size === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    cut.destroy();

    // The server never answered the part: the client went away first.
    await expect(answered).resolves.toBe(false);

    // Once tus has written what it took, the size on disk settles.
    let size = -1;
    let settled = (await stat(stagedFile)).size;
    while (settled !== size && Date.now() < deadline) {
      size = settled;
      await new Promise((resolve) => setTimeout(resolve, 200));
      settled = (await stat(stagedFile)).size;
    }

    // The aborted part holds no lock, so HEAD answers at once rather than
    // after tus's lock drain (3 s).
    const asked = Date.now();
    const status = await head(user, location);
    expect(Date.now() - asked).toBeLessThan(2000);
    const offset = Number(status.headers['upload-offset']);
    expect(offset).toBe(size);
    expect(offset).toBeGreaterThan(0);
    expect(offset).toBeLessThanOrEqual(FIRST_PART);

    const rest = await patch(user, location, offset, LARGE_PNG.subarray(offset));

    expect(rest.status).toBe(200);
    const stored = await db.client.mediaObject.findUniqueOrThrow({ where: { id: rest.body.media.id } });
    await expect(readFile(resolve(mediaRoot, stored.driverKey))).resolves.toEqual(LARGE_PNG);
  });

  // A storage outage isn't a refusal of the upload: it stays, with its bytes,
  // and an empty PATCH at its end finishes it once storage is back (#62). The
  // outage is a folder the api may not write to, which root ignores.
  (process.getuid?.() === 0 ? it.skip : it)(
    'keeps an upload that storage failed to take, and finishes it on an empty PATCH once storage is back (#62)',
    async () => {
      const user = await actors.user();
      const location = await started(user);
      expect((await patch(user, location, 0, LARGE_PNG.subarray(0, FIRST_PART))).status).toBe(204);
      const userDir = join(mediaRoot, 'users', user.user.id);
      await mkdir(userDir, { recursive: true });
      await chmod(userDir, 0o500);

      try {
        const failed = await patch(user, location, FIRST_PART, LARGE_PNG.subarray(FIRST_PART));

        expectErrorEnvelope(failed, { status: 503, code: null });
        expect((await head(user, location)).headers['upload-offset']).toBe(String(SIZE));
        await expect(staged()).resolves.toEqual([idOf(location)]);
      } finally {
        await chmod(userDir, 0o700);
      }

      const retried = await patch(user, location, SIZE, Buffer.alloc(0));

      expect(retried.status).toBe(200);
      const stored = await db.client.mediaObject.findUniqueOrThrow({ where: { id: retried.body.media.id } });
      expect(stored.sizeBytes).toBe(BigInt(SIZE));
      await expect(openUploads(user.user.id)).resolves.toBe(0);
      await expect(staged()).resolves.toEqual([]);
    },
  );

  it('answers protocol discovery without a session, with the version and the size limit (#62)', async () => {
    const response = await request(baseUrl).options(ROUTE);

    expect(response.status).toBe(204);
    expect(response.headers['tus-version']).toBe('1.0.0');
    expect(Number(response.headers['tus-max-size'])).toBeGreaterThan(SIZE);
    expect(response.headers['tus-extension']).toContain('creation');
    expect(response.headers['tus-extension']).not.toContain('creation-defer-length');
  });

  // A browser's OPTIONS is never a simple request: its preflight passes first,
  // and then this answer needs the origin's headers of its own to be read.
  it('answers discovery so that a page on an allowed origin can read it (#62)', async () => {
    const response = await request(baseUrl).options(ROUTE).set('Origin', baseUrl);

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(baseUrl);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers['access-control-expose-headers']).toContain('Tus-Max-Size');
    // The api's own list stays beside tus's (#1507, #202).
    expect(response.headers['access-control-expose-headers']).toContain('Retry-After');
    expect(Number(response.headers['tus-max-size'])).toBeGreaterThan(SIZE);
  });

  it("lets a browser's preflight for an upload send tus's headers (#62)", async () => {
    const response = await request(baseUrl)
      .options(`${ROUTE}/${createId()}`)
      .set('Origin', 'https://client.example')
      .set('Access-Control-Request-Method', 'PATCH')
      .set('Access-Control-Request-Headers', 'tus-resumable,upload-offset,content-type');

    expect(response.status).toBe(204);
    const allowed = String(response.headers['access-control-allow-headers']).toLowerCase().split(',');
    expect(allowed).toEqual(expect.arrayContaining(['tus-resumable', 'upload-offset', 'content-type']));
    expect(response.headers['access-control-allow-methods']).toContain('PATCH');
  });
});
