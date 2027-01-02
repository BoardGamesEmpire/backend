# Translated exceptions (#143)

Error messages returned to API clients are localized at the edge. Services stay
decoupled from `I18nService` — they throw a normal Nest exception naming a
catalog **key**; a single global filter resolves it against the request's
locale.

## The pattern

```ts
import { t } from '@bge/i18n';
import { NotFoundException } from '@nestjs/common';

throw new NotFoundException(t('errors.language.not_found', { id }));
```

- Use the **standard Nest exception** for the status you want
  (`NotFoundException` → 404, `BadRequestException` → 400, …). The exception
  type still owns the status code.
- Wrap the message in `t(key, args)`. `key` is type-checked against the
  generated catalog types (`I18nPath`) — an unknown key fails `tsc` (see
  [typed-keys.md](./typed-keys.md)).
- `args` fill `{placeholder}`s in the catalog string
  (`"Language with id {id} not found"`).

Do **not** inject `I18nService` into services and translate there. The only
component that touches translation is the filter.

Text put into a message appears as written: an id of `$t(errors.game.not_found)`
is shown as those characters. Every edge renders its `t()` markers with
`renderI18nMessage` (`@bge/i18n`), which sees to that; a marker's args never go
to `I18nService.translate` directly (#1603). Validation messages are the
exception: they are rendered by nestjs-i18n itself and show only the field and
its constraints (see [translated-validation.md](./translated-validation.md)).

## The error envelope (#1260)

Every HTTP error the api answers leaves in one shape, apart from the bodies
better-auth writes itself (below):

```jsonc
{ "statusCode": 409, "error": "Conflict", "message": "<translated>", "code": "CATALOG_ENTRY_CHANGED" }
```

- `statusCode` is the response status.
- `error` is that status's standard reason phrase (`STATUS_CODES[status]`, or
  `"Error"` for a status Node names none for). It is never a custom label.
- `message` is plain-language copy: one string, or a list of strings for a
  validation 400.
- `code` is present exactly when the error names one specific refusal. It is
  SCREAMING_SNAKE (`CATALOG_ENTRY_CHANGED`, `QUOTA_EXCEEDED`), so a client can
  branch on it, or announce its own copy for it, without parsing the message.
  There is no generic per-status code: a plain 404 or an unknown 500 carries
  none. The framework's own refusals carry these (#527, #634, #1261):
  - `ROUTE_NOT_FOUND`: a 404 for a request no route matched;
  - `REQUEST_TOO_LARGE`: a 413 for a body over the limit, here and on
    `/api/auth`;
  - `REQUEST_UNREADABLE`: any other 4xx for a request body-parser or Express
    can't read, with its own status, such as a 400 for malformed JSON or a 415
    for an unknown charset;
  - `REQUEST_PATH_UNREADABLE`: a 400 for a path the server can't read: one
    Express can't decode (`%FF`), or one holding a NUL (`%00`), which
    `UnreadablePathMiddleware` refuses, not the framework (#1504);
  - `UPLOAD_TOO_LARGE`: a 413 for a media upload over the size limit (#1605);
  - `UPLOAD_INVALID`: a 400 for any other media upload the server can't take or
    read, such as one cut off before its end, a file in the wrong field, or a
    multipart type other than `multipart/form-data` (#1605). A file of a
    disallowed type is a 415 and a request with no file a 400, neither with a
    code. On the resumable upload route it carries tus's own status instead,
    such as 412 for a request without `Tus-Resumable` or 501 for an extension
    the server doesn't offer (#62);
  - `RATE_LIMITED`: a 429 from a throttler tier, over HTTP and WebSocket, and
    from `/api/auth`'s own rate limiter.

  A 404 that a client may read as a statement about a row names the row:
  `COLLECTION_ENTRY_NOT_FOUND` for a collection entry the user can't see
  (missing, already removed, or not theirs, which the 404 never tells apart),
  `COLLECTION_COPY_NOT_FOUND` for a copy the same way, and
  `COLLECTION_REVISION_NOT_FOUND` for a revision of a copy or of a rating
  change: missing, a revision of another one, or one whose stored values can't
  be read back, and `COLLECTION_RATING_CHANGE_NOT_FOUND` for a rating change
  the same way as a copy, one taken back included on every route but its
  take-back and the undo of it (#1231). A 404 without such a code, `ROUTE_NOT_FOUND` above all, says
  nothing about any row (#634).

- The collection's other refusals (#1231), each with its own code:
  - `COLLECTION_COPY_LIMIT_REACHED`: a 409 for an entry whose user already
    owns its most copies, with that number in `limit`; removed and taken-back
    copies don't count;
  - `COLLECTION_COPY_NOT_REMOVED`: a 409 for a change to the removal of a copy
    that has not been removed;
  - `COLLECTION_LAST_COPY`: a 409 for taking back the last copy the user owns
    of a game, which would leave the game with none;
  - `COLLECTION_CONDITION_DIGITAL`: a 400 for a condition on a digital copy;
  - `COLLECTION_DATE_IN_FUTURE`: a 400 for an acquisition, removal or rating
    change date on a day that has begun nowhere on Earth yet, judged at
    UTC+14, with the date it refused in `field` (`acquiredOn`, `occurredOn` or
    `removedOn`);
  - `COLLECTION_DATE_ORDER`: a 400 for a removal before the acquisition;
  - `COLLECTION_CURRENCY_UNKNOWN`: a 400 for a price whose currency is not an
    ISO 4217 code;
  - `COLLECTION_RELEASE_PLATFORM_MISMATCH`: a 400 for a copy's edition that is
    a release of another platform game than its entry's;
  - `COLLECTION_STORE_PHYSICAL`: a 400 for a store on a physical copy (#933).

  A copy's release, or an add's platform game, that doesn't exist answers the
  404 the list routes give the same row, `GAME_RELEASE_NOT_FOUND` or
  `PLATFORM_GAME_NOT_FOUND`, and so does one deleted while the write ran. A
  copy's store that doesn't exist answers `STORE_NOT_FOUND`, the 404 the store
  routes give, and a retired one answers `STORE_RETIRED`, a 409, unless the
  copy already names it (#933).

- Any other field (a quota's `limit`, a permission catalog refusal's `problems`) sits
  beside these. No field can override `statusCode`, `error` or `message`. A
  record's status travels as `state` (an invite's, a nomination's), never as
  `status`, which RFC 9457 problem details keep for the HTTP status code (#1114).

`errorEnvelope(status, message, fields?)` in `@bge/i18n` builds it. Every
producer goes through it: the global filter and the controller-scoped plugin
and storage filters (via `translateException`), the WebSocket payloads
(via `renderErrorBody`), the last-resort filter for errors that aren't
`HttpException`s, the Host check that answers before Nest sees a request, and
`/api/auth`'s own answers. A failed health check is an envelope too:
Terminus's `error` map gives way to the reason phrase, and `details` still names
every check that failed.

**Bodies that better-auth writes itself**, our own `APIError` throws in the
auth gates among them, keep its `{ code, message }` shape.

**A sign-in provider's callback answers with a redirect**, not a body: the code
is the redirect's `error`, and the message its `error_description`. An after
hook gives every refusal there a message from the catalog
(`libs/api/auth/src/lib/provider-callback-messages.ts`, #1056). A description
is kept only when its code is one of our gates', which render it from the
catalog. A provider's own description is replaced, and logged; better-auth's
and its plugins' fixed English (`BANNED_USER`, for one) is replaced too. The
client's own query on its error address is kept as written. A code the table
doesn't list gets
`errors.auth.sign_in_provider_failed`. A link has a table of its own, worded
for someone already signed in, and its fallback is
`errors.auth.provider_link_failed` (#2121). A flow that expired, or that
better-auth refused before it read the flow's state, could be either one, so
`errors.auth.provider_flow_expired` and `errors.auth.provider_flow_unavailable`
name both. Like every message under `/api/auth`, these render in the fallback
locale (#1817).

### What the framework writes (#527)

Nest, the throttler, body-parser and multer answer some errors themselves, in
English and without `error`. Each of these is replaced at its source, so it
leaves as the envelope with catalog copy (`errors.request.*`, or
`errors.upload.*` for a media upload) in the request locale:

- **`UnknownErrorFilter`**, a global `@Catch()` registered so that it is tried
  last, answers everything that isn't an `HttpException`:
  - a database outage, from a middleware, a guard or a handler, is logged and
    answered 503 `DATABASE_UNAVAILABLE` with `errors.database.unavailable`
    (#1172). `isDatabaseUnavailableError` in `@bge/database` decides what an
    outage is, and a frame, a WebSocket handshake and `/api/auth` answer it
    the same way. A deadlock is not one: it keeps its 409
    `TRANSACTION_DEADLOCK`;
  - an `http-errors` error thrown inside a handler, where Nest doesn't map it,
    is answered as `I18nExceptionFilter` answers body-parser's, below;
  - anything else, a bug's `Error`, a 5xx, or another library's error that
    only carries a status (better-auth's `APIError`), is logged and answered
    as a 500 with `errors.request.failed` and no code. An `http-errors` error
    is told apart by its `expose` flag, and one that is unexposed or a 5xx is
    answered this way too.

  The thrower's own text never reaches the client. It extends
  `I18nExceptionFilter` and answers through it, so the two render alike.

- **`MediaUploadInterceptor`** (`libs/api/media`) runs multer itself, with a
  storage engine that streams the file to the staging folder (#1251), so no Nest
  `FileInterceptor` answers a refused upload with multer's or its parser's text.
  It throws a `CodedHttpException` in its place: `UPLOAD_TOO_MANY_FIELDS`,
  `UPLOAD_TOO_MANY_PARTS`, `UPLOAD_FIELD_TOO_LARGE` and `UPLOAD_TOO_LARGE` for
  multer's limits, or `UPLOAD_INVALID` with `errors.upload.invalid` for anything
  else it can't read. The original error stays on the `cause`, and an
  `UPLOAD_INVALID` that isn't multer's own logs its text as a warning. The 415
  for a type the server doesn't take is its `fileFilter`'s own, and the engine's
  refusals (`UPLOAD_TOO_MANY_OPEN`, `QUOTA_EXCEEDED`) pass through unchanged
  (#1605).
- **`TusUploadServer`** (`libs/api/media`) runs `@tus/server` for resumable
  uploads, which writes its own answers in plain text (#62). Its error hook,
  and a `write` that catches the answers tus gives without the hook, send the
  envelope as JSON in their place: `UPLOAD_OFFSET_MISMATCH` for a part that
  doesn't start where the upload ends, `UPLOAD_NOT_FOUND`, `UPLOAD_TOO_LARGE`
  for more bytes than declared, and `UPLOAD_INVALID` for any other 4xx, with
  tus's status. A 5xx is logged and answered with `errors.request.failed`. The
  last part's refusal at finalize keeps its own code and status, and a storage
  failure there is answered as `StorageExceptionFilter` answers it, through the
  same `storageRefusal`. The upload is usually kept, so an empty PATCH at its
  end finishes it later; not when the bytes already stored couldn't be removed
  (the row stays claimed for the sweep: the retry answers 409
  `UPLOAD_ALREADY_FINISHING` and HEAD 404), nor for an upload sent whole with
  its POST, which is dropped, as its client never got a Location. The route refuses before tus runs: `UPLOAD_LENGTH_REQUIRED`
  with `errors.upload.declared_length_required` is a 400 there, as tus's
  protocol asks, where the multipart routes answer it with 411 and
  `errors.upload.length_required`; `UPLOAD_METADATA_INVALID` with
  `errors.upload.metadata_invalid`; `UPLOAD_FORBIDDEN` with
  `common.forbidden.action` for any request of an upload that is a
  contribution, when the caller may not contribute media; and
  `UPLOAD_ALREADY_FINISHING` for a part or a cancel of an upload a finalize has
  claimed.
- **`RateLimitGuard`** replaces `ThrottlerGuard` app-wide, and is the base of
  `WsThrottlerGuard`. It throws a `CodedHttpException` 429, `RATE_LIMITED`,
  in place of "ThrottlerException: Too Many Requests". The headers the
  throttler sets, `Retry-After` among them, are unchanged.
- **`I18nExceptionFilter`** answers what Nest makes an `HttpException` from
  before any filter sees it, with the parser's or the router's own text. Nest
  keeps the original error as the exception's `cause`, which is how the filter
  recognises it. That text never reaches the client:
  - a body over the limit (body-parser's 413) is `REQUEST_TOO_LARGE`, with
    `errors.request.too_large`;
  - any other request body-parser or Express can't read, malformed JSON
    included, keeps its 4xx status and is `REQUEST_UNREADABLE`, with
    `errors.request.unreadable`. The text goes to the log as a warning. A 404
    gets no code here (#634);
  - a path Express can't decode is a 400 `REQUEST_PATH_UNREADABLE`, with
    `errors.request.path_unreadable`, logged the same way (#1261).

  It also answers a 404 for a request no route matched, where Nest says
  `Cannot GET /x`, with `ROUTE_NOT_FOUND` and `errors.request.route_not_found`.
  It reads Express's `req.route`, which is
  set exactly when a route matched, so a 404 a handler throws is never
  stamped. A 404 that already carries a code keeps it, even one a middleware
  throws before routing.

Nest's `ParseEnumPipe` is not replaced: `PATCH /quotas/:scope/:scopeId/:resource`
(`quotas.controller.ts`) answers an unknown scope with a 400 that carries Nest's
own "Validation failed (enum string is expected)", in English in every locale
and with no code.

### Throwing a coded refusal

A refusal that names a code is thrown as a `CodedHttpException`:

```ts
import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';

throw new CodedHttpException(Http.Conflict, 'CATALOG_ENTRY_CHANGED', t('errors.permission_catalog.entry_changed'));

// Machine-readable detail goes in `fields`, server-side context in `cause`.
throw new CodedHttpException(
  Http.UnprocessableEntity,
  'CATALOG_ENTRY_REFUSED',
  t('errors.permission_catalog.entry_refused'),
  {
    fields: { problems },
  },
);
```

Its body is already the envelope, with the marker left unrendered until the
edge. Its code wins over a field named `code`, and `ErrorCode`
(`Uppercase<string>`) refuses a lowercase code at compile time. The lint rule
`bge/no-uncoded-exception-body` refuses a `{ code }` body thrown through any
other exception class (`RpcException` aside, whose code is the gRPC status).

A family of refusal classes derives its codes from the class name with
`toErrorCode`: `PluginConsentActStaleError` → `PLUGIN_CONSENT_ACT_STALE`, and the
deadlock's `TransactionDeadlockError` → `TRANSACTION_DEADLOCK`, and
`AccountDeletedError` → `ACCOUNT_DELETED`, the 401 for a write whose actor's
account was deleted while it ran (#1824). The name is a
pinned string, never read from the class, so a rename or minification cannot
change the code.

## How it resolves

`t()` returns an `I18nMessage { key, args }`. Nest stores it as the exception's
response body, and `I18nExceptionFilter` (registered globally via `APP_FILTER`
in `apps/api`) recovers it and renders the error envelope:

```jsonc
{ "statusCode": 404, "error": "Not Found", "message": "<translated>" }
```

Locale comes from `AuditContextService.getLocale()` — the value the entry seam
resolves into CLS **before guards run** — so guard-thrown errors (auth,
throttling) are translated too. `I18nContext.current()` is intentionally not
used: it is unset for exceptions thrown before nestjs-i18n's interceptor. When
CLS holds no locale, the global filters resolve one from the request's
`Accept-Language` header (see below), and that degrades to `FALLBACK_LOCALE`
(`en`).

An exception **without** a `t()` payload gets the envelope too: a string body
(a library's own text) becomes the `message`, and an object body keeps its
fields and gains `statusCode` and `error` (#1260).

### Refusals thrown before the locale exists

The entry seam runs as ordered middleware (`AppModule.configure`):
`HttpActorMiddleware` resolves the actor, then `LocaleResolutionMiddleware`
resolves the locale. It has to come second, because the actor's stored language
preference heads its precedence chain. Some errors are raised while CLS holds no
locale yet:

- `HttpActorMiddleware`'s own refusals: an invalid API key, or one whose owner
  no longer exists (`errors.api_key.invalid`), an API key whose owner is banned
  (`errors.api_key.owner_banned`), a write that carries the session cookie from
  a page the server doesn't trust (`errors.origin.not_allowed`), an impersonated
  session (`errors.auth.impersonated_session`);
- body-parser's refusals, such as the 413. Its middleware comes from
  `BetterAuthModule`, a global module, and Nest registers a global module's
  middleware ahead of the app's own, so it runs before any CLS scope exists
  (#527);
- Express's refusal of a path it can't decode. That same middleware is a wildcard
  route registered ahead of the app's own, so the path is decoded, and refused,
  as that route is matched (#1261).

For these, the global filters (`I18nExceptionFilter`, and `UnknownErrorFilter`
through it) resolve the locale from the request's `Accept-Language` header
alone, with `LocaleResolutionService.resolveAcceptLanguage`, which reads no
database (#508's option A). The stored preference isn't known yet, so it can't
win here. Everything thrown later — guards, pipes, handlers — sees the resolved
locale.

### Controller-scoped filters

The global `I18nExceptionFilter` only runs when no more-specific filter handles
the exception first. A **controller-scoped** filter (`@UseFilters(...)`) that
maps a lower-layer error and renders the response itself (via `super.catch`)
therefore runs _instead of_ the global filter — Nest invokes only the most
specific match. Such a filter must render markers itself: map the error to a
status and a marker, build an `HttpException` from them (a
`CodedHttpException` when it names a code), and hand
`translateException(exception, i18n, auditContext)`'s result, the same one the
global filter sends, to `super.catch`. Inject `I18nService` and
`AuditContextService` for it — and make sure the controller's **module** can
resolve them. A filter bound by class (`@UseFilters(MyFilter)`) has its
constructor dependencies resolved from the host module's injector, so a missing
one fails at app **bootstrap**, not per-request. `I18nModule` (nestjs-i18n) is
`@Global`, so `I18nService` is always in scope; `AuditContextModule` is **not**
global, so the module must import it explicitly.

```ts
// media StorageExceptionFilter — controller-scoped, so it renders itself
const refusal = new HttpException(t('errors.storage.unavailable'), Http.ServiceUnavailable, { cause: exception });

super.catch(translateException(refusal, this.i18n, this.auditContext), host);
```

`libs/api/media` does this for its storage filter. Keep such filters
**narrow** (`@Catch(SpecificError)`), never a bare `@Catch()`: a catch-all on a
controller shadows the global exception _and_ validation filters for every route
on it, silently bypassing translation.

### Structured bodies (a marker beside machine-readable fields)

Most exceptions carry the `t()` marker _as the whole body_. A few carry
machine-readable fields the client reads programmatically **beside** the human
message: `QuotaExceededException` returns `resource`, `scope`, `limit`,
`currentUsage` and `attemptedAmount` next to its `message` and its code. Build
these as a `CodedHttpException` with `fields`:

```ts
// libs/common/quota QuotaExceededException
super(Http.PaymentRequired, 'QUOTA_EXCEEDED', t(QUOTA_EXCEEDED_MESSAGE[resource]), {
  fields: { resource, scope, limit: limit.toString() /* …currentUsage, attemptedAmount */ },
});
```

`renderErrorBody` renders the `message` in the request locale and keeps every
other field, the status and the `cause`. A `t()` marker inside a field is
rendered too, up to eight levels down, by the walk the success path uses
(`resolveMarkers`), so a list of issues can carry one marker per issue (#1173).
Its `error` is the status's reason phrase, `"Payment Required"`, like every
other error's (#1260).

### Plugin refusals

The plugin routes answer the runtime's errors through `PluginExceptionFilter`
(`libs/api/plugin`), a controller-scoped filter that maps each error class to
a status, a catalog key and its fields. The code is the class's `name` in
upper snake case (`PluginSettingsUndeclaredError` is
`PLUGIN_SETTINGS_UNDECLARED`), and a spec fails when an error `@bge/plugin`
exports has no mapping. The codes plugin settings and secrets add or change
(#581, #228):

| Code                              | Status | Catalog keys                                                                                                | Fields                               |
| --------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `PLUGIN_SETTINGS_UNDECLARED`      | 422    | `errors.plugin.settings_undeclared_household`, `_server`, `_user`                                           | `slug`, `part`                       |
| `PLUGIN_UNIT_CONFIG_REQUIRED`     | 409    | `errors.plugin.unit_config_required`; `errors.plugin.unit_config_document_required` when `documentRequired` | `slug`, `issues`, `documentRequired` |
| `PLUGIN_SERVER_SETTINGS_REQUIRED` | 409    | `errors.plugin.server_settings_required`                                                                    | `slug`                               |
| `PLUGIN_CONFIG_VALIDATION`        | 422    | `errors.plugin.config_invalid`                                                                              | `slug`, `issues`                     |

A refused plugin secret is not a code of its own: its issue joins the settings
document's in `issues[]`, at the path `secrets.<name>` with a `secret-*`
keyword.

Each issue's `message` is translated (#1173), here and in the `issues[]` of a
refused plugin manifest and the `warnings[]` of a plugin response. The plugin
libraries write their own English `message`, which the logs and `bge-plugin`
print, and put the values behind it in `params`. The API swaps the `message`
for a `t()` marker chosen by the issue's code or keyword
(`libs/api/plugin/src/lib/issues`), and the edge renders it. `params` stays on
the response, so a client can say the same thing in its own words. An error an
operator must act on is logged with the English `message`, through the
renderer's `logFields`.

### Errors thrown into plugin code

Some errors never reach the API: they are thrown into plugin code, which
catches them by their stable `code`. They carry no catalog key and no
translation, since no client renders them. `PluginUnitNotServedError`
(`PLUGIN_UNIT_NOT_SERVED`, #228) is thrown by `context.config.unit()` and
`context.secrets.unit()` when the unit the plugin acts for is not served.
`context.http` rejects a refused outbound request with
`PLUGIN_OUTBOUND_DOMAIN_NOT_DECLARED` or the outbound HTTP service's own
code. Their codes are upper snake case, as the API's are.

### Copy that cannot render

A catalog entry whose template string-format rejects makes the translation
throw. `renderMarkerOrKey` (`@bge/i18n`), which `renderErrorBody` renders
through, logs it and answers with the marker's key in its place, so the response
is still a full envelope with its status, and a structured body keeps its other
fields and its code. A throw would escape the filter: over HTTP the client would
get Express's own 500, and a WebSocket frame no answer. The args stay off the
wire, since some carry request input. The response interceptor and
`WsTranslator`, for the copy a gateway sends itself, answer this way too. Mail
doesn't: `renderMail` throws, and that mail isn't sent.

### Where no edge translates it

An exception can be thrown where no filter translates it: in a worker, in a
gRPC server, or in code that logs or stores it before the filter runs. There
its `.message` names the marker's key and args (#501), for example
`errors.gateway_registry.auth_type_not_implemented {"authType":"Bearer"}`, or
the key alone when there are no args. A marker's `message` is what Nest copies
into the exception's own, so the stack, a log line and a stored `Job.error` all
say which refusal it was, not just `"Not Implemented Exception"`.

The **client-facing** response is unaffected — it always carries the translated
message. The marker still serializes as its brand, key and args alone: its
`message` lives on the prototype, which `JSON.stringify` and the response
cache's serializer skip.

A `CodedHttpException` names its marker the same way, although its body's
`message` is the marker rather than the body itself.

Two cases still get the class phrase, or no log line at all:

- **An object body built by hand** whose `message` is a marker, such as
  `new BadRequestException({ message: t('…') })`. Nest reads only a string
  `message`, so `.message` is the class phrase (`"Bad Request Exception"`).
  Throw a whole-body marker or a `CodedHttpException` instead.
- **A gRPC server** logs no `HttpException`: Nest's default RPC filter answers
  "Internal server error" and skips logging it (#574).

### On WebSocket frames (#180)

No app-wide filter runs on a gateway message, so `I18nExceptionFilter` never
sees one. The gateways' own `WsErrorFilter` renders a thrown marker instead,
through the same `renderErrorBody` behind `translateException`, and sends it in
the WS error envelope:
the HTTP envelope plus the frame's `pattern` and `correlationId`. A structured
body keeps its extra fields, its code among them, under the status's reason
phrase, as over HTTP.

- **The locale** is resolved once per connection, at the handshake: the user's
  stored preference, then the handshake's `Accept-Language`, then `en`. It is
  stored on `client.data.locale`, and each frame's CLS scope carries it. A
  changed preference therefore applies from the socket's next connection,
  where over HTTP it applies within the preference cache's 60 s.
- **A refused connection** is told why in the handshake's `Accept-Language`
  alone: there is no user yet whose preference could count.
- **What a gateway sends itself**, such as a `search:error` frame, is not
  thrown, so no filter sees it. The gateway renders it with `WsTranslator`,
  from the socket's locale.
- **The framework's own copy is catalog copy**, as over HTTP (#527): an
  unexpected error's 500, on a frame and at the handshake, says
  `errors.request.failed`, and a frame over its throttle limit gets the
  `RATE_LIMITED` 429. A frame whose session has ended is refused with catalog
  copy, `errors.auth.session_invalid` (#511).
- **Over HTTP, a request with no credential** is refused by `ActorAuthGuard`
  (#529). It keeps the code better-auth's guard sent, `UNAUTHORIZED`, in the
  error envelope, and renders its `message` from `errors.auth.unauthenticated`,
  whose English is still "Unauthorized". It has no WebSocket counterpart: a
  socket without a credential is refused at the handshake.

## Adding a new message

1. Add the key to the right catalog file under
   `libs/common/i18n-core/src/lib/i18n/en/` (e.g. `errors.json`), with
   `{placeholder}`s for any interpolated values.
2. Run `npm run i18n:generate` so your editor sees the new key. The types are
   generated, not committed — every `typecheck` and every app `build`
   produces them on demand.
3. Throw with `t('your.new.key', { ...args })`.

## Scope

- **HTTP and WebSocket** (see above). The gRPC actor interceptors' refusals stay
  English on purpose: Nest answers them with a generic "Internal server error"
  and logs none of them, so nothing reads their text (#574; see
  [string-inventory.md](./string-inventory.md) §5).
- This issue (#143) establishes the pattern + filter and converts one exemplar
  site (`language.service.ts`). Converting the remaining ~165 throw sites — and
  collapsing repeated messages into shared `common.*` keys — is Phase 3 (#144);
  see [string-inventory.md](./string-inventory.md) §4 for the shared-key plan.
