import type { Actors } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import { stopChild } from '@bge/testing-e2e/child-process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { mintApiKey } from '../support/api-key';
import type { LaunchedApi } from '../support/api-launch';
import { launchApi } from '../support/api-launch';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { AnalyticsSinkFixture, Delivery } from './analytics-sink-fixture';
import { placeAnalyticsSink, SINK_LOG_MARKER } from './analytics-sink-fixture';

/**
 * Analytics events from a signed-in app to an installed sink, on the wire
 * (#49). The suite's api starts before any plugin could be placed, so this
 * file starts an api of its own, with two sinks already in its plugins root.
 * The suite runs one spec file at a time, so no other file sees them.
 */
describe('analytics events sent on to an installed sink (#49)', () => {
  const EVENTS_PATH = '/api/analytics/events';
  const DISCOVERY_PATH = '/api/discovery/server';

  const suiteBaseUrl = requireBaseUrl(process.env);
  const output: string[] = [];

  let db: TestDatabase;
  let actors: Actors;
  let api: LaunchedApi | undefined;
  let baseUrl: string;
  let mediaRoot: string;
  let pluginsRoot: string;

  /** A sink whose data goes to someone else, so it names a privacy policy. */
  let vendor: AnalyticsSinkFixture;

  /** A sink of the operator's own, with no policy to name. */
  let house: AnalyticsSinkFixture;

  beforeAll(async () => {
    db = createTestDatabase();
    pluginsRoot = await mkdtemp(path.join(tmpdir(), 'bge-e2e-analytics-'));
    mediaRoot = await mkdtemp(path.join(tmpdir(), 'bge-e2e-analytics-media-'));
    vendor = await placeAnalyticsSink(pluginsRoot, {
      displayName: 'Vendor Analytics',
      recipientPrivacyPolicyUrl: 'https://vendor.test/privacy',
    });
    house = await placeAnalyticsSink(pluginsRoot, { displayName: 'House Analytics', recipientPrivacyPolicyUrl: null });

    // The api loads what the rows say when it boots, so they come first.
    await vendor.arrange(db.client);
    await house.arrange(db.client);

    // Every level, so the log assertions below cover debug lines as well.
    api = await launchApi({ ...process.env, LOG_LEVEL: 'debug' }, mediaRoot, pluginsRoot);
    baseUrl = api.baseUrl;
    api.child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString('utf8')));
    api.child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString('utf8')));

    actors = createActors({ baseUrl, prisma: db.client });
  });

  beforeEach(async () => {
    await vendor.arrange(db.client);
    await house.arrange(db.client);
  });

  afterAll(async () => {
    await stopChild(api?.child);
    await rm(mediaRoot, { recursive: true, force: true });
    await rm(pluginsRoot, { recursive: true, force: true });
    await db.close();
  });

  const discover = async (headers: Readonly<Record<string, string>>, at: string = baseUrl) =>
    (await request(at).get(DISCOVERY_PATH).set(headers).expect(200)).body as {
      analyticsRecipients?: { displayName: string; id: string; recipientPrivacyPolicyUrl: string | null }[];
      serverPlugins: { slug: string }[];
    };

  /** The id the app would record the user's consent against. */
  const recipientIdOf = async (sink: AnalyticsSinkFixture, headers: Readonly<Record<string, string>>) => {
    const listed = (await discover(headers)).analyticsRecipients ?? [];
    const recipient = listed.find((entry) => entry.displayName === sink.displayName);

    if (recipient === undefined) {
      throw new Error(`discovery does not list '${sink.displayName}'`);
    }

    return recipient.id;
  };

  const batchFor = (...recipients: string[]) => ({
    schemaVersion: 1,
    recipients,
    deviceId: randomUUID().replaceAll('-', ''),
    events: [
      {
        id: randomUUID(),
        name: 'collection.game_added',
        occurredAt: '2026-12-18T12:00:00+01:00',
        properties: { gameKind: 'BaseGame', players: 4, favorite: true },
      },
    ],
  });

  const send = (batch: object, headers: Readonly<Record<string, string>>) =>
    request(baseUrl).post(EVENTS_PATH).set(headers).send(batch);

  const delivered = (sink: AnalyticsSinkFixture, deviceId: string): Promise<Delivery[]> =>
    pollUntil(
      async () => {
        const deliveries = await sink.deliveriesFor(deviceId);

        return deliveries.length > 0 ? deliveries : undefined;
      },
      { description: `'${sink.displayName}' to be handed the batch` },
    );

  /** The first line the api wrote that holds every one of `parts`. Its logs arrive a moment after the answer. */
  const logged = (...parts: string[]): Promise<string> =>
    pollUntil(
      async () =>
        output
          .join('')
          .split('\n')
          .find((line) => parts.every((part) => line.includes(part))),
      { description: `a log line holding ${parts.join(' and ')}` },
    );

  /** The line that reports a request as answered, which only that line's `responseTime` marks. */
  const answered = (requestId: string): Promise<string> => logged(requestId, 'responseTime');

  it('lists both sinks as analytics recipients, on the api that runs them and on no other', async () => {
    const user = await actors.user();

    const { analyticsRecipients } = await discover(user.headers);

    expect(analyticsRecipients).toHaveLength(2);
    expect(analyticsRecipients).toEqual(
      expect.arrayContaining(
        [vendor, house].map((sink) => ({
          id: expect.stringMatching(/^[0-9a-f]{32}$/),
          displayName: sink.displayName,
          recipientPrivacyPolicyUrl: sink.recipientPrivacyPolicyUrl,
        })),
      ),
    );

    // The suite's own api reads the same rows, and lists both as plugins, but
    // has loaded neither.
    const elsewhere = await discover(user.headers, suiteBaseUrl);

    expect(elsewhere.serverPlugins.map((plugin) => plugin.slug)).toEqual(
      expect.arrayContaining([vendor.slug, house.slug]),
    );
    expect(elsewhere).not.toHaveProperty('analyticsRecipients');
  });

  it('hands a batch to the recipient it names and no other, as sent', async () => {
    const user = await actors.user();
    const batch = batchFor(await recipientIdOf(vendor, user.headers));

    await send(batch, user.headers).expect(202);

    const [delivery] = await delivered(vendor, batch.deviceId);

    expect(delivery.batch).toStrictEqual({ schemaVersion: 1, deviceId: batch.deviceId, events: batch.events });
    expect(await house.deliveriesFor(batch.deviceId)).toEqual([]);
  });

  it('tells a sink nothing about who sent a batch, in what it is handed or in what it logs', async () => {
    const user = await actors.user();
    const batch = batchFor(await recipientIdOf(vendor, user.headers));
    const requestId = randomUUID();
    const correlationId = randomUUID();

    await send(batch, { ...user.headers, 'x-request-id': requestId, 'x-correlation-id': correlationId }).expect(202);

    const [delivery] = await delivered(vendor, batch.deviceId);

    expect(delivery.actor).toEqual({
      kind: 'plugin',
      pluginId: vendor.pluginId,
      trigger: { kind: 'system', reason: 'analytics-delivery' },
      unit: { scopeType: 'Server' },
    });
    expect(JSON.stringify(delivery)).not.toContain(user.user.id);
    expect(JSON.stringify(delivery)).not.toContain(correlationId);

    // The request's own line names both ids, so a line that carried the
    // request along would show them.
    expect(await answered(requestId)).toContain(correlationId);

    const sinkLine = await logged(SINK_LOG_MARKER, batch.events[0].id);

    expect(JSON.parse(sinkLine)).toMatchObject({ context: `plugin:${vendor.slug}` });
    expect(JSON.parse(sinkLine)).not.toHaveProperty('req');
    expect(sinkLine).not.toContain(requestId);
    expect(sinkLine).not.toContain(correlationId);
    expect(sinkLine).not.toContain(user.user.id);
  });

  it('takes a batch from an anonymous session, and from no API key and no stranger', async () => {
    const user = await actors.user();
    const anonymousUser = await actors.anonymous();
    const key = await mintApiKey(baseUrl, db.client, user);
    const recipientId = await recipientIdOf(vendor, anonymousUser.headers);
    const byKey = batchFor(recipientId);
    const byStranger = batchFor(recipientId);
    const byGuest = batchFor(recipientId);

    await send(byKey, key.headers).expect(403);
    await send(byStranger, {}).expect(401);
    await send(byGuest, anonymousUser.headers).expect(202);

    // The accepted batch went last, so anything from the refused two would be
    // there by now.
    await delivered(vendor, byGuest.deviceId);

    expect(await vendor.deliveriesFor(byKey.deviceId)).toEqual([]);
    expect(await vendor.deliveriesFor(byStranger.deviceId)).toEqual([]);
  });

  it('accepts a batch naming a recipient it does not have, and delivers it nowhere', async () => {
    const user = await actors.user();
    const gone = batchFor('0'.repeat(32));
    const next = batchFor(await recipientIdOf(vendor, user.headers), await recipientIdOf(house, user.headers));

    await send(gone, user.headers).expect(202);
    await send(next, user.headers).expect(202);
    await delivered(vendor, next.deviceId);
    await delivered(house, next.deviceId);

    expect(await vendor.deliveriesFor(gone.deviceId)).toEqual([]);
    expect(await house.deliveriesFor(gone.deviceId)).toEqual([]);
  });

  it('drops a sink that is switched off, from discovery and from delivery', async () => {
    const user = await actors.user();
    const vendorId = await recipientIdOf(vendor, user.headers);
    const houseId = await recipientIdOf(house, user.headers);

    await db.client.plugin.update({ where: { id: vendor.pluginId }, data: { enabled: false } });

    expect((await discover(user.headers)).analyticsRecipients).toEqual([expect.objectContaining({ id: houseId })]);

    const batch = batchFor(vendorId, houseId);

    await send(batch, user.headers).expect(202);
    await delivered(house, batch.deviceId);

    expect(await vendor.deliveriesFor(batch.deviceId)).toEqual([]);
  });

  it('refuses a body over the size limit, which a batch within every other limit can pass', async () => {
    const user = await actors.user();
    const batch = batchFor(await recipientIdOf(vendor, user.headers));
    const [event] = batch.events;
    // As many properties as an event holds, each name and value as long as allowed.
    const properties = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`p${index}`.padEnd(64, 'x'), 'T'.repeat(64)]),
    );

    const { body } = await send(
      { ...batch, events: Array.from({ length: 100 }, () => ({ ...event, properties })) },
      user.headers,
    ).expect(413);

    expect(body.code).toBe('REQUEST_TOO_LARGE');
    expect(await vendor.deliveriesFor(batch.deviceId)).toEqual([]);
  });

  it('writes a device id to no log line, whether it takes the batch or refuses it', async () => {
    const user = await actors.user();
    const key = await mintApiKey(baseUrl, db.client, user);
    const recipientId = await recipientIdOf(vendor, user.headers);
    const taken = batchFor(recipientId);
    const [event] = taken.events;
    const attempts = [
      { batch: taken, headers: user.headers, status: 202 },
      {
        batch: { ...batchFor(recipientId), events: [{ ...event, properties: { note: 'free text is refused' } }] },
        headers: user.headers,
        status: 400,
      },
      { batch: batchFor(recipientId), headers: {}, status: 401 },
      { batch: batchFor(recipientId), headers: key.headers, status: 403 },
    ];

    for (const { batch, headers, status } of attempts) {
      const requestId = randomUUID();

      await send(batch, { ...headers, 'x-request-id': requestId }).expect(status);
      await answered(requestId);
    }

    await delivered(vendor, taken.deviceId);
    await logged(SINK_LOG_MARKER, taken.events[0].id);

    const everything = output.join('');

    for (const { batch } of attempts) {
      expect(everything).not.toContain(batch.deviceId);
    }
  });
});
