import type { LiveRecheckTarget } from '@bge/live';
import { liveTopicRoom } from '@bge/live';
import type { Socket } from 'socket.io';
import { z } from 'zod';

/**
 * A well-formed re-check target: its live topic and its user are strings
 * where it has them, and it has one of the two (#1534).
 */
const liveRecheckTargetSchema = z
  .object({ topic: z.string().optional(), userId: z.string().optional() })
  .refine(({ topic, userId }) => topic !== undefined || userId !== undefined);

/** The well-formed targets of a list that arrived unchecked, and how many of its entries were dropped (#1534). */
export interface CheckedLiveRecheckTargets {
  readonly dropped: number;
  readonly targets: LiveRecheckTarget[];
}

/**
 * Checks re-check targets that arrive unchecked (#1534). They come from a
 * live topic type's `targets`, which is feature code handed whatever was
 * emitted under its domain event's name, and from other api processes.
 * Answers the entries that are well-formed, with how many were not, or
 * `undefined` when `candidate` isn't a list at all. The caller logs what was
 * dropped, since it knows where the targets came from.
 */
export function checkLiveRecheckTargets(candidate: unknown): CheckedLiveRecheckTargets | undefined {
  if (!Array.isArray(candidate)) {
    return undefined;
  }

  const targets = candidate.flatMap((entry: unknown) => {
    const parsed = liveRecheckTargetSchema.safeParse(entry);

    return parsed.success ? [parsed.data] : [];
  });

  return { dropped: candidate.length - targets.length, targets };
}

/** What every live topic's room name starts with, so a socket's live topics can be read from its rooms (#1534). */
const LIVE_TOPIC_ROOM_PREFIX = liveTopicRoom('');

/** The live topics a socket follows: those whose rooms it is in (#1534). */
export function followedLiveTopics(client: Socket): string[] {
  return [...client.rooms]
    .filter((room) => room.startsWith(LIVE_TOPIC_ROOM_PREFIX))
    .map((room) => room.slice(LIVE_TOPIC_ROOM_PREFIX.length));
}
