import { LIVE_PRESENCE_HEARTBEAT_MS, LIVE_PRESENCE_TTL_MS, livePresenceKey } from './live-presence';

describe('live presence (#1538)', () => {
  it('keys a live topic by the whole live topic string, under one prefix to list or clear them by', () => {
    expect(livePresenceKey('import:b1')).toBe('bge:live:presence:import:b1');
    expect(livePresenceKey('event:e1:chat')).toBe('bge:live:presence:event:e1:chat');
  });

  it('keeps an entry alive for three heartbeats, so a missed or slow one never drops a followed live topic', () => {
    expect(LIVE_PRESENCE_TTL_MS).toBeGreaterThanOrEqual(3 * LIVE_PRESENCE_HEARTBEAT_MS);
  });
});
