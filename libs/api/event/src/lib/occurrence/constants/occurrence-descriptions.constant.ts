/**
 * What an occurrence's `policy` holds, on every route that answers with one
 * (#796, #1211). A date's policy has no read permission of its own, so it is
 * served under the event policy's. The live routes answer with a date too
 * (#1747).
 */
export const OCCURRENCE_POLICY_DESCRIPTION =
  '`policy` is the date’s own policy, only what the date overrides of the event’s: a field that is `null`, ' +
  'or a list that is empty, is the event’s, and `platformTypesUnrestricted`, `platformsUnrestricted` and ' +
  '`capacityUnrestricted` set to `true` mean no restriction of that kind on that date. `policy` is `null` when ' +
  'the actor doesn’t have permission to read the event’s policy, or when the date has no policy of its own ' +
  'and takes everything from the event’s (#796, #1211).';

/**
 * What a date's `liveState` and `endsAt` say, on every route that serves a
 * date, the event routes included (#1747). The server works both out on each
 * read and stores neither.
 */
export const OCCURRENCE_LIVE_DESCRIPTION =
  'Each date carries `liveState` and `endsAt`, which the server works out on every read and never stores ' +
  '(#1747). `liveState` is `NotOpen` until a host opens the date or its first check-in does (#1748), `Live` ' +
  'while it runs, and `Ended` once a host ends it, it is cancelled, or it ends on its own. `endsAt` is when ' +
  'the date ends or ended, and `null` ' +
  'while it is `NotOpen`. A date ends on its own at the later of its scheduled end and a number of hours ' +
  'after it went live; once a host reopens it, that many hours after the ' +
  'reopening. The hours are the server’s ' +
  '`liveDateAutoEndHours` setting, and a change to it applies from the next read, to dates that are live ' +
  'right now too.';

/**
 * What a live date does to its event, for the routes that serve an event
 * (#1747). The occurrence routes serve no event status, so they leave it out.
 */
export const EVENT_LIVE_STATUS_DESCRIPTION =
  'While one of its dates is live, an event’s `status` is `Ongoing`, before its scheduled start too.';

/**
 * What `attendance.chat` holds on an event read (#1550): the acting user's own
 * standing in the event chat, and nobody else's.
 */
export const ATTENDANCE_CHAT_DESCRIPTION =
  '`attendance.chat` is the acting user’s own read position, unread count and chat mute in the event chat, ' +
  '`{ lastReadSequence, unreadCount, chatMutedAt }`, deleted messages and their own left out of the count. ' +
  '`chatMutedAt` is when they muted the chat for themselves, `null` if they haven’t. `attendance.chat` is `null` ' +
  'when they can’t read the chat, an API key included.';

/**
 * What an event list row's `occurrences` and `policy` hold (#1026): each is
 * read under its own read permission, as `GET /events/:id` reads them.
 */
export const LIST_ROW_PARTS_DESCRIPTION =
  'Each row’s `occurrences` and `policy` are the dates and policy the actor may read, each checked on its own: ' +
  '`[]` and `null` for an actor without permission to read them, such as an API key limited to events. `policy` ' +
  'has the shape `GET /events/:id` serves, with its allowed lists (`allowedPlatformTypes`, `allowedPlatformIds`, ' +
  '`allowedCategoryIds`). `status` is worked out from every date of the event, whichever of them the actor may read.';
