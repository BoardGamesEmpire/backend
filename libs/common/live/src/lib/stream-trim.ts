/**
 * The two Redis commands a trim needs, which node-redis's client answers. Named
 * here so this lib depends on no Redis client (#1546).
 */
export interface StreamTrimClient {
  /** `TIME`: whole seconds, and the microseconds past them. */
  time(): Promise<readonly string[]>;

  xTrim(key: string, strategy: 'MINID', threshold: number, options: { strategyModifier: '=' }): Promise<number>;
}

/**
 * Removes the stream's entries older than `retentionMs` (#1546). A live frame
 * carries what it says, chat messages' text included, and a length cap alone
 * keeps a quiet server's entries, a deleted message's among them, for as long
 * as it takes to fill.
 *
 * - `=`, not `~`: an approximate trim drops only whole nodes of the stream, so
 *   a quiet server's few entries could all stay.
 * - Redis's clock, not this process's: an entry id holds the time Redis gave
 *   it, so a process whose clock ran fast would trim entries another process
 *   has not read yet.
 *
 * `XTRIM … MINID` needs Redis 6.2.
 */
export async function trimStreamByAge(client: StreamTrimClient, stream: string, retentionMs: number): Promise<void> {
  const [seconds, microseconds] = await client.time();
  const now = Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);

  await client.xTrim(stream, 'MINID', now - retentionMs, { strategyModifier: '=' });
}
