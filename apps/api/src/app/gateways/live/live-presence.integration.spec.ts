import type { LivePresence } from '@bge/live';
import { LIVE_PRESENCE, LiveEvents, livePresenceKey } from '@bge/live';
import { LivePresenceRecorder } from '@bge/live-emitter';
import { randomUUID } from 'node:crypto';
import type { LiveHarness } from './testing/live-harness';
import { noteTopic, SHARED, startLiveHarness, until } from './testing/live-harness';

const OWNER = 'user-owner';
const OTHER = 'user-other';

/**
 * What the live namespace records about who follows a live topic (#1538),
 * over a real socket.io server and client. The adapter's room events decide
 * it, so every way a socket can leave is shown to take its entry away: the
 * api never has to hook the subscribe, unsubscribe and disconnect paths one
 * by one.
 */
describe('live presence in the live namespace (#1538)', () => {
  let harness: LiveHarness;
  let presence: LivePresence;
  let instanceId: string;

  beforeAll(async () => {
    harness = await startLiveHarness();
    presence = harness.app.get<LivePresence>(LIVE_PRESENCE);
    instanceId = harness.app.get(LivePresenceRecorder).instanceId;
  });

  afterEach(async () => {
    await harness.reset();
  });

  afterAll(async () => {
    await harness.close();
  });

  const writesTo = (topic: string) => harness.sockets.writes.filter(({ key }) => key === livePresenceKey(topic));

  it("records this instance when a live topic's first subscriber joins, and says the live topic is watched", async () => {
    const topic = noteTopic(OWNER, 'groceries');
    const socket = await harness.connectedAs(OWNER);

    await harness.subscribed(socket, topic);

    expect(writesTo(topic)).toEqual([{ command: 'zadd', key: livePresenceKey(topic), member: instanceId }]);
    await expect(presence.isWatched(topic)).resolves.toBe(true);
  });

  it('says a live topic is not watched before anyone follows it', async () => {
    await expect(presence.isWatched(noteTopic(OWNER, 'nobody-follows'))).resolves.toBe(false);
  });

  it('writes nothing for a second subscriber of a live topic this instance already holds', async () => {
    const topic = noteTopic(SHARED, 'board');
    const first = await harness.connectedAs(OWNER);
    const second = await harness.connectedAs(OTHER);
    await harness.subscribed(first, topic);
    const before = writesTo(topic).length;

    await harness.subscribed(second, topic);

    expect(before).toBe(1);
    expect(writesTo(topic)).toHaveLength(1);
  });

  it('keeps the entry until the last subscriber unsubscribes, then removes it', async () => {
    const topic = noteTopic(SHARED, 'board');
    const first = await harness.connectedAs(OWNER);
    const second = await harness.connectedAs(OTHER);
    await harness.subscribed(first, topic);
    await harness.subscribed(second, topic);

    first.emit(LiveEvents.Unsubscribe, { correlationId: randomUUID(), topic });
    await until(() => harness.membersOf(topic).length === 1);
    expect(writesTo(topic).map(({ command }) => command)).toEqual(['zadd']);
    await expect(presence.isWatched(topic)).resolves.toBe(true);

    second.emit(LiveEvents.Unsubscribe, { correlationId: randomUUID(), topic });
    await until(() => harness.membersOf(topic).length === 0);

    expect(writesTo(topic)).toEqual([
      { command: 'zadd', key: livePresenceKey(topic), member: instanceId },
      { command: 'zrem', key: livePresenceKey(topic), member: instanceId },
    ]);
    await expect(presence.isWatched(topic)).resolves.toBe(false);
  });

  it('removes the entry when the last subscriber disconnects without unsubscribing', async () => {
    const topic = noteTopic(OWNER, 'groceries');
    const socket = await harness.connectedAs(OWNER);
    await harness.subscribed(socket, topic);

    socket.disconnect();
    await until(() => harness.membersOf(topic).length === 0);

    expect(writesTo(topic).map(({ command }) => command)).toEqual(['zadd', 'zrem']);
    await expect(presence.isWatched(topic)).resolves.toBe(false);
  });

  it('writes nothing for a subscribe that is refused', async () => {
    const socket = await harness.connectedAs(OWNER);

    const answer = await harness.subscribe(socket, { correlationId: randomUUID(), topic: noteTopic(OTHER, 'diary') });

    expect(answer).toHaveProperty('refused');
    expect(harness.sockets.writes).toEqual([]);
  });

  it("writes nothing for a socket's own room or its user and session rooms, which are not live topics", async () => {
    const socket = await harness.connectedAs(OWNER);
    await harness.sentinel(socket, OWNER);

    expect(harness.sockets.writes).toEqual([]);
  });
});
