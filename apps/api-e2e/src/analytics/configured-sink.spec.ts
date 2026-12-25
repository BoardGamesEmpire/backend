import type { Actors } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import { stopChild } from '@bge/testing-e2e/child-process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import type { LaunchedApi } from '../support/api-launch';
import { launchApi } from '../support/api-launch';
import type { LoopbackAllowance } from '../support/loopback-allowance';
import { readLoopbackAllowance } from '../support/loopback-allowance';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { AnalyticsSinkFixture } from './analytics-sink-fixture';
import { placeAnalyticsSink } from './analytics-sink-fixture';

/** An analytics service of the operator's own, on loopback: it keeps the body of each POST. */
interface Receiver {
  readonly bodies: string[];
  close(): Promise<void>;
  readonly url: string;
}

async function startReceiver(): Promise<Receiver> {
  const bodies: string[] = [];
  const server = createServer((incoming, response) => {
    // The policy probe asks for a link that isn't there (`readLoopbackAllowance`).
    if (incoming.method !== 'POST') {
      response.writeHead(404).end();

      return;
    }

    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    bodies,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
        server.closeAllConnections();
      }),
  };
}

/** Posts the batch to the host in the settings, and answers what came of it. */
const POST_TO_CONFIGURED_HOST = `async (context, batch) => {
  try {
    const response = await context.http.fetch(context.config.current().host, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(batch),
    });

    return response.status;
  } catch (error) {
    return error.code;
  }
}`;

/**
 * An analytics sink that takes its host from the server's settings (#1293),
 * through the running api. It starts an api of its own, as `analytics.spec.ts`
 * does and for the same reason.
 *
 * One test, in order: the api keeps the settings it last read, while the sweep
 * between tests empties the table they came from.
 */
describe("an analytics sink whose host is in the server's settings (#1293)", () => {
  let db: TestDatabase;
  let actors: Actors;
  let api: LaunchedApi | undefined;
  let baseUrl: string;
  let loopback: LoopbackAllowance | undefined;
  let mediaRoot: string;
  let pluginsRoot: string;
  let first: Receiver;
  let second: Receiver;
  let sink: AnalyticsSinkFixture;

  beforeAll(async () => {
    db = createTestDatabase();
    first = await startReceiver();
    second = await startReceiver();
    pluginsRoot = await mkdtemp(path.join(tmpdir(), 'bge-e2e-configured-sink-'));
    mediaRoot = await mkdtemp(path.join(tmpdir(), 'bge-e2e-configured-sink-media-'));
    sink = await placeAnalyticsSink(pluginsRoot, {
      displayName: 'Self-hosted Analytics',
      recipientPrivacyPolicyUrl: null,
      manifest: {
        network: { outboundDomains: [{ setting: 'host' }] },
        config: {
          server: {
            schema: {
              type: 'object',
              properties: { host: { type: 'string', format: 'uri', title: 'Server address' } },
            },
            secrets: [],
          },
        },
      },
      send: POST_TO_CONFIGURED_HOST,
    });

    // The api loads what the row says when it boots, so it comes first.
    await sink.arrange(db.client);

    api = await launchApi(process.env, mediaRoot, pluginsRoot);
    baseUrl = api.baseUrl;
    actors = createActors({ baseUrl, prisma: db.client });
    loopback = await readLoopbackAllowance({ actors, baseUrl, db, probeOrigin: first.url });
  });

  beforeEach(async () => {
    await sink.arrange(db.client);
  });

  afterAll(async () => {
    try {
      await loopback?.restore();
    } finally {
      await stopChild(api?.child);
      await first.close();
      await second.close();
      await rm(mediaRoot, { recursive: true, force: true });
      await rm(pluginsRoot, { recursive: true, force: true });
      await db.close();
    }
  });

  it('is offered once its host is set, follows the host, and sends only where the policy allows', async () => {
    const admin = await actors.admin();
    const user = await actors.user();
    const settingsPath = `/api/plugins/${sink.slug}/settings`;

    const saveHost = (host: string) =>
      request(baseUrl).patch(settingsPath).set(admin.headers).send({ config: { host } });

    const recipientId = async (): Promise<string | undefined> => {
      const { body } = await request(baseUrl).get('/api/discovery/server').set(user.headers).expect(200);
      const listed = (body.analyticsRecipients ?? []) as { displayName: string; id: string }[];

      return listed.find((entry) => entry.displayName === sink.displayName)?.id;
    };

    /** Sends one event for the recipient, and answers the device id it carries. */
    const sendTo = async (recipient: string): Promise<string> => {
      const deviceId = randomUUID().replaceAll('-', '');
      await request(baseUrl)
        .post('/api/analytics/events')
        .set(user.headers)
        .send({
          schemaVersion: 1,
          recipients: [recipient],
          deviceId,
          events: [
            {
              id: randomUUID(),
              name: 'collection.game_added',
              occurredAt: '2026-12-18T12:00:00+01:00',
              properties: { players: 4 },
            },
          ],
        })
        .expect(202);

      return deviceId;
    };

    const outcomeOf = (deviceId: string): Promise<unknown> =>
      pollUntil(async () => (await sink.deliveriesFor(deviceId))[0]?.outcome, {
        description: 'the sink to have tried its host',
      });

    // No host yet: there is nobody to ask users about.
    expect(await recipientId()).toBeUndefined();

    // A value that names no host the plugin could use is refused at its setting.
    const refused = await saveHost('ftp://127.0.0.1').expect(422);

    expect(refused.body).toMatchObject({
      code: 'PLUGIN_CONFIG_VALIDATION',
      issues: [{ path: '/host', keyword: 'outbound-host' }],
    });
    expect(await recipientId()).toBeUndefined();

    // Set: offered with no restart. The outbound HTTP policy still decides
    // about a private address.
    await saveHost(first.url).expect(200);
    const firstId = await pollUntil(recipientId, { description: 'discovery to list the sink' });

    expect(await outcomeOf(await sendTo(firstId))).toBe('SSRF_REJECTION');
    expect(first.bodies).toEqual([]);

    await loopback?.allow();
    const taken = await sendTo(firstId);

    expect(await outcomeOf(taken)).toBe(204);
    expect(first.bodies).toEqual([expect.stringContaining(taken)]);

    // Another port of the same host is another recipient, and what a user
    // agreed to send to the old one goes nowhere.
    await saveHost(second.url).expect(200);
    const secondId = await pollUntil(
      async () => {
        const id = await recipientId();

        return id === firstId ? undefined : id;
      },
      { description: 'discovery to list the sink under another id' },
    );
    const forTheOld = await sendTo(firstId);
    const forTheNew = await sendTo(secondId);

    // Sent last, so anything from the batch before it would be there by now.
    expect(await outcomeOf(forTheNew)).toBe(204);
    expect(await sink.deliveriesFor(forTheOld)).toEqual([]);
    expect(second.bodies).toEqual([expect.stringContaining(forTheNew)]);
    expect(first.bodies).toHaveLength(1);

    const settings = await request(baseUrl).get(settingsPath).set(admin.headers).expect(200);

    expect(settings.body.outboundHosts).toEqual([new URL(second.url).host]);
  });
});
