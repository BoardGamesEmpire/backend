/**
 * The Lua scripts behind live presence (#1538). Each reads the time from Redis
 * itself (`TIME`), never from the calling host, so every api instance and every
 * reader measures an entry's expiry on one clock. On the hosts' own clocks, a
 * reader running more than the TTL ahead of an api instance would see every
 * entry that instance writes as already expired, and answer "nobody follows
 * this" for a live topic someone does follow.
 *
 * Each script reaches the one key it is given, so it works where keys live in
 * different slots, as on a Redis Cluster or Dragonfly with emulated cluster
 * mode.
 */

/** Redis's own time in milliseconds, as the first lines of each script. */
const REDIS_NOW_MS = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
`;

/**
 * Counts the unexpired entries of one live topic. KEYS[1] is its presence key.
 * An entry's score is when it expires, so only the ones still to come count.
 */
export const COUNT_PRESENCE_SCRIPT = `${REDIS_NOW_MS}
return redis.call('ZCOUNT', KEYS[1], now, '+inf')
`;

/**
 * Writes one api instance's entry for one live topic. KEYS[1] is the presence
 * key, ARGV[1] the instance id and ARGV[2] how long the entry lasts, in
 * milliseconds.
 *
 * It first drops the entries that have already expired: those of an instance
 * that died without cleaning up, or whose removal failed. Expired entries no
 * longer count, but while another instance keeps the key alive nothing else
 * would remove them, and each api start brings a new instance id. Then it
 * scores this instance by when its entry expires and pushes the key's own
 * expiry out, so a key nobody refreshes disappears.
 */
export const WRITE_PRESENCE_SCRIPT = `${REDIS_NOW_MS}
local ttl = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', '(' .. now)
redis.call('ZADD', KEYS[1], now + ttl, ARGV[1])
redis.call('PEXPIRE', KEYS[1], ttl)
return 1
`;
