# analytics

Analytics ingest (#49): `POST /api/analytics/events`, which takes the events of a user who agreed and passes them to the analytics recipients that user agreed to.

- The batch is checked for shape, not against a catalog of events. A property value is a number, a boolean, an opaque id or an enum token; free text is refused. The check can't tell a one-word name from a token, or a phone number from a count, so the app must not send personal details.
- A batch that holds the sender's own account id anywhere is refused with a 400 (`ANALYTICS_NAMES_SENDER`), since it would tell the recipients who sent it.
- A 202 is final. A 503 (`ANALYTICS_BUSY`) or a 429 means the app keeps the events and sends them again later.
- A 413 (`REQUEST_TOO_LARGE`) means the body is over the server's 256 KB limit, which 100 large events can pass: the app sends fewer at a time.
- The server stores no batch and writes none to its log. A device id can still reach a log line in two ways: the warning about a body that isn't valid JSON quotes a few characters of it, and a sink plugin can log what it is given, which its contract asks authors not to do.

Delivery, and which sinks are recipients, are in `@bge/analytics-host`.

## Running unit tests

Run `npm run nx test analytics` to execute the unit tests via [Jest](https://jestjs.io).
