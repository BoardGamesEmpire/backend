import type { SessionEnding } from '@bge/auth';
import { sessionRoom, userRoom } from '@bge/live';
import type { BaseClientData } from '@bge/shared';
import type { Namespace, Socket } from 'socket.io';
import { z } from 'zod';

/**
 * The event one api process sends the others, through the adapter's
 * `serverSideEmit`, when it sees a session end, so each closes its own
 * sockets of that session (#1535). It carries the {@link SessionEnding}:
 * ids and a time, never a token.
 */
export const SESSION_ENDED_EVENT = 'bge:session-ended';

/**
 * How long a namespace remembers a session's end, to refuse a socket of that
 * session as it connects (#1535). A socket whose handshake read its session
 * just before the end reaches its rooms only after the rest of its handshake,
 * a locale lookup among it, and is accepted a tick later, so the end has to
 * outlast that, not just a tick. Each entry is dropped after it, so that the
 * record stays small, unless a handshake that began before the end is still
 * running: the entry is kept until it finishes, however long it takes.
 */
export const CONNECTING_REFUSAL_TTL_MS = 10_000;

/**
 * A {@link SessionEnding} as another api process sends it (#1535). The message
 * reaches this process through the adapter's Redis stream, so it is parsed
 * before it is acted on.
 */
export const sessionEndingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: z.string().min(1), userId: z.string().min(1) }).readonly(),
  z.object({ kind: z.literal('user'), revokedBefore: z.number(), userId: z.string().min(1) }).readonly(),
]) satisfies z.ZodType<SessionEnding>;

/**
 * Whether `ending` ends the session of the socket whose data is `data`
 * (#1535). A user-wide end ends the user's sessions created before
 * `revokedBefore`, as better-auth judges them, so a session created at that
 * very moment, or since, lives on.
 */
export function endsSocket(
  ending: SessionEnding,
  data: Pick<BaseClientData, 'sessionCreatedAt' | 'sessionId' | 'userId'>,
): boolean {
  if (ending.kind === 'session') {
    return data.sessionId === ending.sessionId;
  }

  return data.userId === ending.userId && data.sessionCreatedAt < ending.revokedBefore;
}

/**
 * The connected sockets on `namespace`, on this process, whose session
 * `ending` ends, to close (#1535).
 *
 * Every authenticated socket joins its session's and its user's rooms in the
 * handshake middleware, so the room holds every candidate. One in the room
 * but not yet among the namespace's sockets is still connecting, and is
 * passed over: socket.io adds it a tick after the middleware accepts it, and
 * the namespace's {@link RecentEndings} refuse it then.
 */
export function socketsEnding(namespace: Namespace, ending: SessionEnding): Socket[] {
  const room = ending.kind === 'session' ? sessionRoom(ending.sessionId) : userRoom(ending.userId);
  const connected: Socket[] = [];

  for (const id of namespace.adapter.rooms.get(room) ?? []) {
    const client = namespace.sockets.get(id);
    if (client && endsSocket(ending, client.data)) {
      connected.push(client);
    }
  }

  return connected;
}

/** A remembered entry and the timer that forgets it. */
interface Remembered<T> {
  readonly timer: NodeJS.Timeout;
  readonly value: T;
}

/**
 * The session endings one namespace handled in the last
 * {@link CONNECTING_REFUSAL_TTL_MS}, whether this api process saw them or
 * another one did, for the namespace to refuse a socket of an ended session
 * as it connects (#1535).
 *
 * A socket's handshake reads its session, resolves its locale, and only then
 * joins its rooms, so a session that ends in between finds no socket of its
 * in any room. Remembering the end by session and by user, rather than by the
 * sockets it found, covers that socket too, and reads nothing from Redis.
 *
 * Each handshake is marked from its start until its socket is checked, or it
 * is refused, or its connection closes ({@link handshake}). An end is kept
 * past its time while a handshake that began before it is still marked, so a
 * handshake slower than the time can't outlast the end it must be refused
 * for.
 *
 * A user-wide end keeps the latest revoked-before time per user, the greatest
 * one, as better-auth does: every session created before an earlier time was
 * created before the later one too. Remembering an end again restarts its
 * time.
 */
export class RecentEndings {
  private readonly sessions = new Map<string, Remembered<true>>();
  private readonly users = new Map<string, Remembered<number>>();

  /**
   * Orders handshakes and ends: each is numbered as it begins or is
   * remembered, so a handshake numbered below an end began before it.
   */
  private sequence = 0;

  /** The numbers of the handshakes still running, oldest first, as a `Set` keeps them. */
  private readonly handshakes = new Set<number>();

  /**
   * Marks a handshake as running, from before it reads its session. The
   * function returned marks it finished, and may be called more than once.
   */
  handshake(): () => void {
    const started = ++this.sequence;
    this.handshakes.add(started);

    return () => void this.handshakes.delete(started);
  }

  /** Remembers `ending` for {@link CONNECTING_REFUSAL_TTL_MS}, or until the handshakes running before it finish. */
  remember(ending: SessionEnding): void {
    if (ending.kind === 'session') {
      this.keep(this.sessions, ending.sessionId, true);
      return;
    }

    const earlier = this.users.get(ending.userId)?.value ?? Number.NEGATIVE_INFINITY;
    this.keep(this.users, ending.userId, Math.max(earlier, ending.revokedBefore));
  }

  /** Whether a remembered end ends the session of the socket whose data is `data`, by {@link endsSocket}'s rule. */
  ends(data: Pick<BaseClientData, 'sessionCreatedAt' | 'sessionId' | 'userId'>): boolean {
    const revokedBefore = this.users.get(data.userId)?.value;

    return this.sessions.has(data.sessionId) || (revokedBefore !== undefined && data.sessionCreatedAt < revokedBefore);
  }

  private keep<T>(entries: Map<string, Remembered<T>>, key: string, value: T): void {
    clearTimeout(entries.get(key)?.timer);
    const remembered = ++this.sequence;
    const arm = (): void => {
      const timer = setTimeout(() => {
        if (this.runningSince(remembered)) {
          arm();
        } else {
          entries.delete(key);
        }
      }, CONNECTING_REFUSAL_TTL_MS);
      timer.unref();
      entries.set(key, { timer, value });
    };

    arm();
  }

  /** Whether a handshake that began before the end numbered `remembered` is still running. */
  private runningSince(remembered: number): boolean {
    const oldest = this.handshakes.values().next();

    return !oldest.done && oldest.value < remembered;
  }
}
