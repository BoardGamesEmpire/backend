# notifications-service

This library was generated with [Nx](https://nx.dev).

## Running unit tests

Run `npm run nx test @board-games-empire/notifications-service` to execute the unit tests via [Jest](https://jestjs.io).

## Adding a notification type

What a notification says and what it opens are worked out each time it is
read, from its type and payload (#1608). The row stores neither the message nor
the target, so the copy can change later and the rows already written follow it.

1. **Payload.** Add the type to the `NotificationType` enum in
   `prisma/models/system/notification.prisma`, which needs a migration
   (`npm run db:migrate:new <name>`) and a client generate (`npm run db:generate`). Add
   an interface for its payload in `src/lib/interfaces`, and its entry in
   `NotificationPayloadMap`. `tsc` fails until the map has one.
2. **Describer.** Add one to the matching file in `src/lib/describe` (`event`,
   `game`, `household` or `server`). It takes the payload and returns
   `describeAs(title, { body, target })` with `t()` markers. The title is
   required; leave out the body and the target when there are none. `tsc` fails
   until `NOTIFICATION_DESCRIBERS` has one. Put into the message only what the
   payload holds as a value, such as a name, and leave times to the client,
   which formats them for its reader. Pass text that the payload's type lets be
   null or blank through `present()`, and give the message without it a key of
   its own, or no body. A row lacking a field its type requires, such as one
   another version wrote, is different: when the message or target needs that
   field, the API shows the generic title instead, so don't fill the gap with a
   placeholder word. Args and ids are checked for you. A field that only picks
   between statements, such as an outcome or a flag, isn't: throw
   `unreadableField()` unless it holds a value its type allows, or fall back to
   copy that is true whatever it holds.
3. **Copy.** Add the title, and the body if there is one, under
   `notifications.<type>` in
   `libs/common/i18n-core/src/lib/i18n/en/notifications.json`, with the type in
   snake_case: `EventRsvpChanged` is `event_rsvp_changed`. Write plain language
   with no markup, then run `npm run i18n:generate`. A message that differs with
   the payload gets one key per variant, as `title_unnamed` does.
4. **Target.** If the notification opens something, use one of the `kind`s in
   `NotificationTarget` (`src/lib/describe/notification-description.ts`). A new
   `kind` also needs its model in
   `libs/api/notifications/src/lib/dto/notification-row.dto.ts`, for the OpenAPI
   document, and an issue in the client's repo: a client opens nothing for a
   `kind` it doesn't know.
5. **Cases.** Add the type's cases to `src/lib/describe/describe-cases.fixture.ts`.
   Each holds a payload, the title and body markers and the target it should
   give, and the English text the markers render to. `describe.spec.ts` fails
   while a type has no case, and `describe.catalog.spec.ts` renders every case
   against the real catalog.

Text a user wrote, such as an event's title, goes into a message as an arg and
appears as written.
