# notifications-service

This library was generated with [Nx](https://nx.dev).

## Running unit tests

Run `nx test notification` to execute the unit tests via [Jest](https://jestjs.io).

## Adding a notification type

What a notification says and what it opens are worked out each time it is
read, from its type and payload (#1608). The row stores only those two, so the
copy can change later and the rows already written follow it.

1. **Payload.** Add the type to the `NotificationType` enum, an interface for
   its payload in `src/lib/interfaces`, and its entry in `NotificationPayloadMap`.
   `tsc` fails until the map has one.
2. **Describer.** Add one to the matching file in `src/lib/describe` (`event`,
   `game`, `household` or `server`). It takes the payload and returns
   `describeAs(title, { body, target })` with `t()` markers. The title is
   required; leave out the body and the target when there are none. `tsc` fails
   until `NotificationDescribers` has one. Put into the message only what the
   payload holds as a value, such as a name, and leave times to the client,
   which formats them for its reader. A payload that lacks something the
   message or target needs makes the reader show the generic title instead, so
   don't fill a gap with a placeholder word.
3. **Copy.** Add the title, and the body if there is one, under
   `notifications.<type>` in
   `libs/common/i18n-core/src/lib/i18n/en/notifications.json`. Write plain
   language with no markup, then run `npm run i18n:generate`. A message that
   differs with the payload gets one key per variant, as `title_unnamed` does.
4. **Target.** If the notification opens something, use one of the `kind`s in
   `NotificationTarget` (`src/lib/describe/notification-description.ts`). A new
   `kind` also needs its model in
   `libs/api/notifications/src/lib/dto/notification-row.dto.ts`, and the client
   learns it from the OpenAPI document.
5. **Cases.** Add the type's cases to `describe-cases.fixture.ts`: a payload,
   and the title, body and target it should give. The specs run every case
   against the real catalog.

Text a user wrote, such as an event's title, goes into a message as an arg and
appears as written.
