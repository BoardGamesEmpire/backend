# Deployment: one image, one role per container

BGE ships as one image that runs any of its four roles, chosen by `BGE_ROLES`, and as one image for each DataGateway. This page is the operator's view of them: what each image holds, what each role needs and when it is ready, and the `split` Compose profile that runs them all. Issue #593 carries the decisions. What happens when a role boots, including migrations, is in [BOOTSTRAP.md](BOOTSTRAP.md), and the Redis connections are in [REDIS.md](REDIS.md).

## The images

One `Dockerfile` at the repository root builds all three, from the root:

| Image                 | Build                                                    | Runs                                     |
| --------------------- | -------------------------------------------------------- | ---------------------------------------- |
| BGE                   | `docker build -t bge .`                                  | the role named by `BGE_ROLES`            |
| BoardGameGeek gateway | `docker build --target boardgamegeek-gateway -t <tag> .` | the BoardGameGeek DataGateway, over gRPC |
| IGDB gateway          | `docker build --target igdb-gateway -t <tag> .`          | the IGDB DataGateway, over gRPC          |

The BGE image is the default target. The DataGateways stay out of it: a deployment adds the ones it wants (#194).

Each image:

- is `node:26-alpine`, pinned by digest, the Node major CI runs. Renovate moves the digest (#599).
- runs as the `node` user (uid and gid 1000), with `NODE_ENV=production` on every channel: an `edge` image is a release channel, not a development build.
- keeps the workspace's layout under `/app`: one production install of every workspace's dependencies, and each bundle at `apps/<app>/dist/main.js`. A bundle runs exactly as it does from a checkout. The three images share that install, so the gateway images are about as large as the BGE image, but pulling all three downloads it once.
- carries the OCI labels `org.opencontainers.image.source`, `.revision`, `.version` and `.created`, from the build arguments `REVISION`, `VERSION` and `CREATED`. They are empty unless passed; CI passes all three (see [Published images](#published-images)). `VERSION` is also the server version the build reports. Without it, an image calls itself a dev build of the next patch, such as `0.5.1-dev` after `0.5.0` (#2076). To build a release from its source, pass the release: `--build-arg VERSION=0.5.0`, or `BGE_BUILD_VERSION=0.5.0` to Compose (see [The split profile](#the-split-profile)).

Building needs network access:

- to the npm registry;
- to `binaries.prisma.sh` for Prisma's schema engine, or to a `PRISMA_ENGINES_MIRROR`;
- to `buf.build` for the gateway protos' dependencies;
- to `ghcr.io` for the web client's image, which is public.

The bundles load their npm dependencies at runtime instead of inlining them, so a package the code imports but `package.json` lists under `devDependencies` would be missing from the image. The build checks for that: every package a bundle requires directly must resolve from the production install, or the build fails naming the bundle and the package (`libs/scripts/src/bundle-externals`). What those packages load in turn, and what the code loads by name at runtime, only a boot from the image shows: CI's image smoke suite boots every role from the images, on every pull request and before every publish (#600).

## The web client

The BGE image carries the web client's build (#598). It is copied from the client's own image, `ghcr.io/boardgamesempire/bge-client-web`, to `apps/api/dist/web`, beside the api's bundle. The `Dockerfile` pins that image by digest in `CLIENT_WEB_IMAGE`, and the BGE image records the reference in its `io.github.boardgamesempire.web.image` label, so every image names the client it carries. The DataGateway images don't carry it.

The api serves the client from its own origin. A browser pointed at the api's URL (`BGE_PUBLIC_URL` in the split profile) loads the app, and the app's sign-in cookies work without a proxy in front.

- **The server's paths stay the server's:** `/api` and everything under it, and likewise `/socket.io`, `/health`, `/metrics`, `/docs` and `/.well-known`. Socket.IO answers under `/socket.io/` before any of the api's routes see it. `/health` itself, `/metrics` and `/docs` belong to the [operational port](#the-operational-port), so on the public port they answer 404.
- **Paths in the build** are served from it.
- **Paths the build lacks:** a browser loading a page gets the app's `index.html`, and the app routes from there. Everything else gets a 404, so a missing script or asset is never answered with a page.
- **Caching:** every file is sent with `Cache-Control: no-cache` and an ETag taken from its content. Flutter names its files the same in every release, so browsers ask about each file on every load, and the api answers 304 for any file the new build didn't change.
- **Content-Security-Policy:** the client's files carry their own policy. It is helmet's default, which the API's own responses keep, with these changes:
  - `'wasm-unsafe-eval'`, because the client compiles WebAssembly;
  - `https:` in `connect-src`, for game images, and for the fonts Flutter fetches from `fonts.gstatic.com` when the text has glyphs its bundled fonts lack, such as emoji or Chinese and Japanese characters;
  - `blob:` and `https:` in `img-src`, for game images. Their URLs point at whatever host the DataGateway reported or a user gave, so until the api serves its own copies (#652), users' browsers load them straight from that host, which sees their IP address (#996);
  - no `upgrade-insecure-requests`, so a deployment on plain HTTP works.

When `apps/api/dist/web` has no `index.html`, the api serves only the API. It logs which case it is at boot. Working on the client locally needs no bundled client: the client repository's dev proxy gives the browser one origin (`docs/dev/web-proxy.md` there).

## Published images

CI publishes the three images to GitHub's container registry from each commit on `master` that passes every check (#600):

| Image                 | Package                                              |
| --------------------- | ---------------------------------------------------- |
| BGE                   | `ghcr.io/boardgamesempire/bge`                       |
| BoardGameGeek gateway | `ghcr.io/boardgamesempire/bge-boardgamegeek-gateway` |
| IGDB gateway          | `ghcr.io/boardgamesempire/bge-igdb-gateway`          |

- **Tags:**
  - `edge` follows `master`: each publish moves it forward to its commit, and never back. The three packages' `edge` move in the same run, the BGE image's first. A run that fails partway leaves the rest where they were until it is re-run or a newer commit publishes, so for images that were tested together, pull one `sha-<short>`.
  - `sha-<short>`, the first seven characters of a commit, names that commit's images and never moves.
  - `X.Y.Z` names one release and never moves (#601). It holds the same images as that commit's `sha-<short>`. There is no `latest` or `stable` yet (#2067). [RELEASING.md](RELEASING.md) says when releases are made.
- **Platforms:** each tag holds a `linux/amd64` and a `linux/arm64` image, and a pull takes the host's. Each was tested on a runner of its own platform, and a tag lists exactly the images that passed.
- **Labels:** `org.opencontainers.image.revision` names the commit, `.version` the server version it reports, and `.created` the commit's date. An `edge` image's version counts the merges since the last release: `0.5.1-edge.25` is the 25th after `0.5.0`, and no two `edge` images share one (#2076). [RELEASING.md](RELEASING.md#how-one-is-made) says how to find its commit.

GHCR creates a package private. Once an org owner has made these public, after their first publish, pulling them needs no credentials.

### Following releases with Renovate

If a repository of yours names these images and Renovate updates it, three of Renovate's defaults matter:

- **Versioning:** set `versioning` to `semver`. By default, Renovate reads the suffix of a container tag, such as `-rc.1`, as a variant of the image and not as a pre-release.
- **Release age:** GitHub's container registry doesn't say when a tag was published. If you set `minimumReleaseAge`, Renovate holds these updates for good, unless `minimumReleaseAgeBehaviour` is `timestamp-optional`. With that setting it proposes them at once, so the wait doesn't protect you here.
- **Automerge:** while the version is `0.x`, a minor release can hold a breaking change, so don't automerge minor updates without reading the notes. A rule for minor and patch updates doesn't cover `digest` updates, which is how a moved `edge` arrives if you pin it by digest.

```json
{
  "packageRules": [
    {
      "matchDatasources": ["docker"],
      "matchPackageNames": ["ghcr.io/boardgamesempire/bge", "ghcr.io/boardgamesempire/bge-*"],
      "versioning": "semver",
      "minimumReleaseAgeBehaviour": "timestamp-optional",
      "groupName": "Board Games Empire"
    }
  ]
}
```

The group puts the BGE image and its DataGateways in one pull request, but Renovate doesn't check that their versions match. If a release was only partly published, some of them stay at the older version. Before you merge, check that they all move to the same one, as they were tested.

## Roles

`BGE_ROLES` names the role a container runs: exactly one, for now. Running several roles in one process is #200. An unset, empty or unknown value, or more than one role, stops the container at once with a message naming the accepted roles.

| Role             | App                        | Listens on                                                                                                              | Ready when                             | Volumes            |
| ---------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------ |
| `api`            | `apps/api`                 | HTTP on `PORT` (default 33333), and the [operational port](#the-operational-port) on `OPERATIONAL_PORT` (default 33334) | `GET /health/ready` answers 200        | media, plugins     |
| `worker`         | `apps/worker`              | nothing                                                                                                                 | no probe: it logs `Bootstrap complete` | media              |
| `gateway-worker` | `apps/gateway-worker`      | nothing                                                                                                                 | no probe: it logs `Bootstrap complete` |                    |
| `coordinator`    | `apps/gateway-coordinator` | gRPC on `COORDINATOR_GRPC_PORT`                                                                                         | a TCP connection to that port succeeds | plugins, read-only |

The DataGateway images listen on gRPC too, each on its `*_GATEWAY_GRPC_PORT`, and are ready on the same TCP check.

What "ready" means here, role by role:

- **The api** answers `/health/ready` once it has booted. That checks Postgres, the api's cache and queue Redis connections, and its storage. `/health/live` answers whenever the server is up. Both answer on the public port and on the operational port, so a probe that can reach only the public port still works. On the public port, `/health/ready` answers its status only: `{ "status": "ok" }` with a 200, or a 503 with the code `NOT_READY` and `"status": "error"`, and never the name of a dependency that is down. On the operational port it answers the full report, with an entry for each dependency and the message of each one that is down, so an operator can see which one failed. The full health report, `/health`, answers on the operational port only ([The operational port](#the-operational-port)). Nothing in the configuration turns these probes off. A first boot migrates and seeds before anything listens, so give the api a startup probe that allows minutes ([BOOTSTRAP.md](BOOTSTRAP.md), "First boot takes longer").
- **The coordinator and the DataGateways** serve no standard gRPC health service (`grpc.health.v1.Health`) yet, so a Kubernetes `grpc` probe fails against them. Probe the port over TCP (`tcpSocket`). The coordinator opens its port once its bootstrap is done; the DataGateways have no database and open theirs at start.
- **`worker` and `gateway-worker`** listen on nothing, so there is nothing to probe. Their `Bootstrap complete` log line is the evidence they came up. A role that fails exits, and the restart policy brings it back.

Real health checks for every role are #612.

## Settings

Every role reads its settings from the environment. `.env.example` lists them for development. A container must have these:

| Setting                                                | Roles                          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                         | all four roles                 | A direct connection, or a connection pooler in session or transaction pooling, not statement pooling; its number of server connections and its idle-transaction timeouts matter ([BOOTSTRAP.md](BOOTSTRAP.md), "The database connection"). Use the database's `public` schema: an empty database cannot yet be migrated into another one. The server's connection pools set the time zone of each database session they open to UTC, on top of any `options` the URL carries; the `TZ` variable does not change it, and `psql` shows times in the zone of its own database session. It sends the setting as the `options` startup parameter, so a PgBouncer in between must be 1.20 or later: earlier versions refuse every connection that carries one. If a database connection doesn't come within 10 seconds, because the database doesn't answer or every connection is in use, the request fails with 503 `DATABASE_UNAVAILABLE` instead of waiting. |
| `DATABASE_MIGRATION_URL`                               | `api`                          | The migration credential. The migrations connect with it, everything else with `DATABASE_URL`, whose database role then needs no DDL rights. A direct connection or session pooling. Optional, unless `DATABASE_URL` goes through transaction pooling. Grants: [BOOTSTRAP.md](BOOTSTRAP.md), "The migration credential".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `REDIS_HOST`, `REDIS_BULLMQ_HOST`                      | all four roles                 | The cache and queue connections. Ports, credentials and TLS are in [REDIS.md](REDIS.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `REDIS_WEBSOCKET_HOST`                                 | all four roles                 | The sockets connection, which every role must point at the same database. The worker and the gateway worker publish live topic frames, such as an import's progress, through it, and every role publishes its server log through it while someone follows it, which is all the coordinator uses it for. A role that can't reach it sends no log records to whoever follows them, and logs one error for the outage. Ports, credentials and TLS are in [REDIS.md](REDIS.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BETTER_AUTH_SECRET`                                   | `api`                          | Required; the api exits without it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `BETTER_AUTH_URL`, `TRUSTED_ORIGINS`                   | `api`                          | The URL clients reach the api at. `BETTER_AUTH_URL` is required: the api exits without it. These and `MEDIA_BASE_URL` also name the addresses the api answers at; see [Behind a reverse proxy](#behind-a-reverse-proxy). The first two decide which web pages may use the api; see [Web pages on another origin](#web-pages-on-another-origin). `TRUSTED_ORIGINS` is optional, and empty by default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `OIDC_PROVIDERS`, `OIDC_<ID>_*`                        | `api`                          | Optional. The sign-in providers; see [Sign-in providers](#sign-in-providers) below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `MEDIA_BASE_URL`                                       | `api`                          | The api's public URL followed by `/api`: the media links it signs point at `<MEDIA_BASE_URL>/media-stream`. The default, `http://localhost:33333/api`, is a development api's, so leaving it unset breaks every link clients follow from elsewhere.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `DATA_ENCRYPTION_KEY`                                  | `api`, `worker`, `coordinator` | Required, at least 10 characters, and the same value in all three: the worker and the coordinator decrypt what the api encrypted. The coordinator reads the plugin secrets of the data-gateway plugins it loads (#581).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GATEWAY_COORDINATOR_HOST`, `GATEWAY_COORDINATOR_PORT` | `api`, `gateway-worker`        | Where the coordinator listens. The api calls it for search, imports and connecting DataGateways; `gateway-worker` calls it for every plugin DataGateway, since those run in the coordinator. The host defaults to `localhost`, so set it when the coordinator runs in a container of its own. The port defaults to the coordinator's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `COORDINATOR_GRPC_HOST`, `COORDINATOR_GRPC_PORT`       | `coordinator`                  | Where it listens. The host defaults to `0.0.0.0`, which accepts connections from other containers, and the port to 50051 in production, gRPC's conventional port.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `*_GATEWAY_GRPC_HOST`, `*_GATEWAY_GRPC_PORT`           | the gateway images             | Where each listens. The host defaults to `0.0.0.0`, and the port to 50051 in production.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `HTTP_HEALTH_CHECK_URLS`                               | `api`                          | Optional. Comma-separated `name\|url` pairs that `GET /health`, on the [operational port](#the-operational-port), checks over HTTP. Off by default, so the server sends nothing until you list a target. Each HTTP check goes through the outbound HTTP policy, so a target on a private address needs the policy to allow it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PLUGIN_PROCESS_MAX_OLD_SPACE_MB`                      | `coordinator`                  | Optional. The most memory, in MiB, the heap of a plugin's separate process may take (#197). A plugin that outgrows it ends its own process, not the coordinator. A whole number, 64 or more; the default is 256.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `BOARDGAMEGEEK_API_KEY`                                | BoardGameGeek gateway          | Required.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `IGDB_CLIENT_ID`, `IGDB_CLIENT_SECRET`                 | IGDB gateway                   | Required.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `IGDB_FETCH_GAMES_MAX_IDS`                             | IGDB gateway                   | Optional. The most games the IGDB gateway fetches in one query, from 1 to 500 (IGDB's limit on a query's rows). Defaults to 50 (#928).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

`DATA_ENCRYPTION_KEY` encrypts the plugin secrets the server stores, such as a plugin's API key (#581), and no read returns them: a plugin's settings show only whether each secret is set. If you change the key, the secrets stored under the old one can no longer be read, and each must be entered again: a server admin enters the server's, a household's owner or admin enters the household's, and each user enters their own. Until then the plugin runs without that secret, and the log of the process that loads the plugin names the plugin, the secret and whose it is, once.

A required setting that is missing or malformed stops the role at boot, and its output names the setting. Every malformed one is named at once, except the sign-in provider settings below, which the api checks only after the others pass.

### Sign-in providers

The `api` can let registered users sign in through identity servers you choose, such as Authentik, Keycloak or Google. None is on by default (#912).

- `OIDC_PROVIDERS` lists the providers' ids, separated by commas. An id holds lowercase letters, digits and hyphens only. It becomes part of the redirect address, and the rule keeps every id's variable names distinct. An empty entry (a trailing comma), a duplicate or any other character stops the api, and the output names each one.
- Each listed id needs four variables, named after the id in upper case with hyphens turned into underscores. For `google-work`: `OIDC_GOOGLE_WORK_DISCOVERY_URL`, `OIDC_GOOGLE_WORK_CLIENT_ID`, `OIDC_GOOGLE_WORK_CLIENT_SECRET` and `OIDC_GOOGLE_WORK_DISPLAY_NAME`. All four are required, and the discovery URL must be an `http` or `https` URL. A missing variable or a malformed discovery URL stops the api and is named, together with any bad id.
- A first sign-in creates a user only when the provider confirms the email address (`email_verified`). Otherwise it is refused with `error=SIGN_IN_PROVIDER_EMAIL_UNVERIFIED`, because a provider that lets people enrol under any address would let someone register an address here before its owner. The api reads the claim from the provider's ID token and from its UserInfo endpoint, so either can confirm the address, but only if it names that same address. A UserInfo answer about a different user than the ID token's refuses the sign-in with `error=unable_to_get_user_info`. `OIDC_<ID>_ALLOW_UNVERIFIED_EMAIL=true` lets that provider through anyway, for one that never sends the claim and that you trust to check addresses. Its users start with their email unverified. The same setting lets a signed-in user link that provider even though it doesn't confirm the email address; any other provider is linked only if it does. The variable is optional; anything but `true` or `false` stops the api and is named.
- To have new people register only through your providers, turn off `allowEmailRegistration` in the server's system settings (#2083). Email sign-up is then refused with 403 and `EMAIL_REGISTRATION_DISABLED`, while everyone who already has a password keeps signing in with it. A change applies to the next request, with no restart. Three things to know first:
  - `allowUserRegistration` is the master switch. While it is off, a first sign-in through a provider is refused as well.
  - The server accepts the change with no provider listed. Nobody new can register themselves then.
  - Anonymous sign-in stays open to anyone (#489). Only `allowUserRegistration` closes it.
- Before you remove a provider from `OIDC_PROVIDERS`, make sure the people who use it can still sign in (#1020). Removing it leaves their link to it in place, but the link no longer signs them in.
  - **The Owner first.** Nobody else can recover the Owner, so check that the Owner has a password, or another listed provider, that works.
  - Someone who registered through a provider has no password. While signed in, they can add one with `POST /api/auth/set-password`, from a session signed in within the last day. It sends no mail. It needs password sign-in on (`USE_EMAIL_PASSWORD_AUTH`). After the provider is removed, someone whose last sign-in is older than that must stay signed in and ask the Owner for a password, because they can't sign in again.
  - A user can't unlink their last working sign-in method. A password counts while password sign-in is on, and a provider counts while it is listed. Passkeys don't count.
  - At startup, the api logs each provider that users are still linked to and that is no longer listed, with how many of them can't sign in with a password or a listed provider. The line is a warning when there are any. It names no one.
  - For someone already left without a way in, the Owner sets a password with `POST /api/auth/admin/set-user-password` and passes it on. Only the Owner can, until admins can be appointed (#422). The password works only while password sign-in is on.
  - Some providers send an email address that password sign-in doesn't take, such as `akadmin@localhost` or one with letters outside ASCII. A password alone doesn't help that person, and the startup line counts them even if they have one. The Owner changes the address first, with `POST /api/auth/admin/update-user` (`{"userId": "…", "data": {"email": "…"}}`), then sets the password.
- A variable of that shape whose id is not listed is ignored and logged as a warning at startup, which catches a typo in an id.
- The client secret can come from a variable of its own, such as a Kubernetes `secretKeyRef`, like any other setting.
- `compose.yaml` passes the api only the variables it names, so put the `OIDC_*` variables under the api service in a `compose.override.yaml`.
- In the provider's own settings, register `<BETTER_AUTH_URL>/api/auth/callback/<id>` as the redirect URI.
- Native apps sign in through the same providers with nothing more to register: the browser still returns to `<BETTER_AUTH_URL>/api/auth/callback/<id>`, and the api hands the app a session of its own. Only the official app's return address, `bge://oauth`, is accepted (#1019); allowing third-party apps is #1048.
- The provider linking policy decides what happens when a provider sign-in carries the email address of a registered user who hasn't linked that provider (#913). Server admins set it in the server's system settings (`providerLinkingPolicy`), and a change applies to the next sign-in, with no restart.
  - Under `SignedIn`, the default, the sign-in is refused with `error=account_not_linked`. The user signs in another way, then links the provider from their sign-in methods.
  - Under `AutomaticWhenVerified`, the sign-in links the provider to that user when the provider confirms the email address and the user's email address is verified here. Today that's the first registered user (the Owner) and users created through a provider that confirms email addresses. Anyone else needs email verification (#439) first; until then the sign-in is refused with `error=account_not_linked`.
  - A provider with `OIDC_<ID>_ALLOW_UNVERIFIED_EMAIL=true` links itself this way only when it does send `email_verified: true`.
  - With `AutomaticWhenVerified`, anyone who controls a registered user's verified email address at one of your sign-in providers can sign in as that user. That includes the Owner, and users who have turned on two-factor sign-in, since a sign-in through a provider doesn't ask for a two-factor code. Choose it only if you trust every provider you list to check the addresses its users hold.
- A signed-in user can link a provider only from a session signed in within the last day (#913). A link started from an older session is refused with 403 and `PROVIDER_LINK_NEEDS_RECENT_SIGN_IN`. The user signs in again, with any sign-in method, then links the provider.
- When the api starts, it asks each provider for its discovery document, one provider at a time. A provider that refuses the connection is skipped, and the api asks it again on the next request that names it, so it recovers with no restart; until then, signing in through it answers that the provider was not found. A provider that accepts the connection and never answers is worse: for about five minutes per such provider, it holds up every request to `/api/auth`, every other request that carries a session or an API key, every WebSocket connection that carries a session (#1023), and every request to the public port that carries an `Origin`, because the api asks better-auth whether that origin is trusted (#1507). Browsers send an `Origin` on a request to another site and on most requests that aren't a GET, preflights included, so a web client on another origin stalls during the hold even before it signs in. Any other request isn't held, so a health check that sends neither a credential nor an `Origin` stays green meanwhile. The API document isn't built at start: the api builds it on the first request for it, on the operational port. That request waits for the same hold for up to 10 seconds, then gets a 503 with the code `API_DOCUMENT_UNAVAILABLE`; the first request after the hold ends gets the document.

## Outgoing mail

The server sends email through an SMTP server you choose: password reset links, and a server admin's test email (#654). The mail settings live in the server settings, not in the environment, so there is no variable to set. A server admin sets them with `PATCH /api/system-settings/:id`.

- **Nothing is sent until a server admin sets an SMTP host and a From address.** Until then, password resets are refused with `MAIL_NOT_CONFIGURED`, and discovery (`/.well-known/bge-identity`) reports `password_reset_available: false`. A change to the mail settings applies to the next email, with no restart.
- **Connection security** is one of three modes. `StartTls`, the default, connects in plain text and then upgrades to TLS, usually on port 587; a server that can't upgrade is refused. `ImplicitTls` uses TLS from the first byte, usually on port 465. `None` uses no TLS at all, for a relay on the same machine or a network you trust. With `None`, the SMTP user and password cross the network unencrypted, so anyone who can watch that network can read them.
- **The worker sends the mail**, connecting straight to the SMTP host. That connection doesn't go through the outbound HTTP policy, so a relay on `localhost` or a private address works. Whether it should go through the policy is being decided with sign-in providers' requests (#982).
- **The SMTP password is encrypted** with `DATA_ENCRYPTION_KEY` before it is stored, and no read returns it: the settings show only `smtpPasswordSet`. If you change `DATA_ENCRYPTION_KEY`, the stored password can no longer be read. Mail then stops with `MAIL_SETTINGS_UNREADABLE` until a server admin enters the password again.
- **A reset link works for `passwordResetLinkLifetimeMinutes`**: 1440 minutes (24 hours) by default, at least 15 and at most 10080 (a week). The email tells the user how long they have, and a link works only once.
- **To check the settings**, a server admin sends a test email with `POST /api/system-settings/mail-test`. It goes to the server admin's own address, and a notification then says whether it was sent or why not.

## Waiting for a busy DataGateway

A DataGateway can answer that its upstream is busy, and say how long to wait. An import's fetch waits that long, then asks again, and the waiting uses up none of the import's retries (#928). A DataGateway that names no wait is asked again after 5 seconds, then 10, doubling up to 5 minutes. A busy DataGateway is healthy, so waiting never counts toward switching it off.

- **An import gives up after `gatewayThrottleMaxWaitHours`**: 24 hours by default, at least 1 and at most 168 (a week). The time is counted from the first of the waits in a row. If the next wait would end past it, the import fails right away with `GATEWAY_THROTTLED` ("The DataGateway stayed busy for too long. Try the import again later."), and the user can import the game again. An attempt that ends any other way, such as a failed call that is retried, ends the run of waits: the next wait starts a new count, with the backoff back at 5 seconds. A server admin sets the limit with `PATCH /api/system-settings/:id`, and a change applies to the next wait, with no restart.
- While an import waits, its status still reads Running (#1805).

## What plugins make the server contact

Browsing a plugin registry makes the server fetch that registry's index, and installing from one of its entries downloads the plugin artifact from the address the entry lists. The official registry's index is on GitHub, at `raw.githubusercontent.com`. A server admin can add other registries by the address of their index, which the server reads there and then. A registry on a private network needs its address allowed in the outbound HTTP policy. A server admin can switch any registry off, the official one too. Once the official registry is switched off, the server contacts GitHub for its index only when a server admin opens that registry's own listing, at `GET /api/plugin-registries/bge-official/entries`.

An update check asks whether a newer release of an installed plugin exists (#1099). It reads the index of the plugin registry the plugin was installed from, unless that registry is switched off, and, when the plugin's manifest names an update address, asks that address too, which is the plugin author's and must use https. A redirect from it is followed only to the same host and port, so the server contacts no other host for the author. The scheduled check is off for every plugin until a server admin turns it on for that plugin, with `PATCH /api/plugins/<slug>/update-check` and `{ "enabled": true }`. While it is on, the server checks about once a day, or as often as the plugin's manifest asks and at most hourly, and on start-up when a check is due. A server admin can also check at once with `POST /api/plugins/<slug>/update-check`, which contacts the same addresses whether or not the scheduled check is on. A request says nothing about your server: no version, id or hostname. The address asked sees the server's IP address, and an author's address also learns that the server has that plugin. A check downloads, stages and installs nothing. To install a release it found in a registry, post it to `POST /api/plugins/artifacts` as that registry's entry, `{ "registry": { "registrySlug", "slug", "version", "channel" } }`; posting its link instead detaches the plugin from its registry. The link is for a release the plugin's author gave. `GET /api/plugins` shows it without its query, where a token can sit, and checking at once answers it whole. While the scheduled check is on, an update that would move it to another host or port, or add an update address where there was none, waits for a server admin's approval. A release that says it fixes a security problem notifies each server admin once, also when a newer release without that note is the one offered.

Posting a plugin artifact sends the names and versions of the dependencies in its `package-lock.json` to npm, at `registry.npmjs.org`, to look up known security problems: the advisory check (#1095). Development dependencies are left out, and nothing else is sent. A dependency is looked up by name wherever it came from, so the name of one from a private registry or a git repository is sent too, and a patched copy that kept npm's name and version is reported like the original. A server admin can run the check again on a waiting artifact with `POST /api/plugins/artifacts/<sha256>/advisory-check`. An artifact with no lockfile, or with nothing in it to check, contacts nobody.

A server that can't reach npm still installs plugins. The artifact response says the dependencies were not checked, and why, and installing the plugin or staging it as an update then needs `"confirmAdvisorySkip": true`. The request goes through the outbound HTTP policy, so adding `registry.npmjs.org` to its `blockedHosts` stops it; that also blocks everything else the server would fetch from that host.

## Your server's privacy policy

As the operator, you are responsible for the privacy policy your server gives the people who use it (#934). The server ships a standard privacy policy in English. It says what the server itself keeps about people, why, and where it sends it. It can't say how people reach you, or how long you keep logs and backups, so read it, and replace it where it doesn't fit how you run the server.

Anyone can read the policy without signing in, at `GET /api/privacy-policy`, which `/.well-known/bge-identity` names in `bge_privacy_policy_endpoint`. The answer is the policy in the best language the server has it in, with the date its text last changed, whether it is the standard privacy policy or the operator's privacy policy, and the languages it can be read in.

You replace the policy one language at a time, through the API or with files. In each language, a text a server admin saves through the API wins over a file. A reader whose language has neither gets the policy in the next language they ask for, or in English.

**Through the API:** a server admin saves the operator's privacy policy in a language with `PUT /api/privacy-policy/<language tag>` and a body of `{ "markdown": "…" }`, such as `PUT /api/privacy-policy/de`. It is served from the next request, with no restart. The language must be one the server knows, though the app need not be translated into it. `DELETE /api/privacy-policy/<language tag>` removes it, and that language's file is served again, if there is one. Server admins hold the `manage:privacy_policy` permission both need, and each change is audited.

**With files:** the api reads the policy files from a directory that holds nothing else: `/app/apps/api/dist/privacy-policy` in the BGE image, or `apps/api/dist/privacy-policy` in a build from source. To replace the files, mount a directory of your own over it. Mount the whole directory, not single files (`subPath`, in Kubernetes). Your directory then takes the place of the shipped one, so it must hold an `en.md`: your own, or the standard one. Each build from source empties `apps/api/dist` and writes the standard files back, so keep your own files outside it, and mount or copy them in after every build. To start from the shipped files, copy them out of a running api:

```sh
docker compose --profile split cp api:/app/apps/api/dist/privacy-policy ./privacy-policy
```

Under Compose, mount the directory in a `compose.override.yaml`:

```yaml
services:
  api:
    volumes:
      - ./privacy-policy:/app/apps/api/dist/privacy-policy:ro
```

In Kubernetes, keep the files in a ConfigMap, one key per file:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: bge-privacy-policy
data:
  en.md: |
    ---
    updated: 2026-12-01
    ---

    # Privacy policy

    This policy explains what this server keeps about you, why it keeps it, and where it goes.
```

Then mount it on the api's container, in the pod template:

```yaml
containers:
  - name: api
    volumeMounts:
      - name: privacy-policy
        mountPath: /app/apps/api/dist/privacy-policy
        readOnly: true
volumes:
  - name: privacy-policy
    configMap:
      name: bge-privacy-policy
```

The api reads the files once, at boot, so a change to them applies when it restarts. In Kubernetes, an edited ConfigMap reaches the mounted directory on its own, but the api serves the change only after it restarts. The api runs as the `node` user (uid 1000), so the files must be readable by it.

**The files:**

- Each file is named after its language tag: `en.md`, `de.md`, `pt-BR.md`.
- Each starts with front matter holding only the date its text last changed, in exactly these three lines, and the policy's Markdown follows:

  ```markdown
  ---
  updated: 2026-12-01
  ---
  ```

- The Markdown is at most 20,000 characters, as a text saved through the API is. Both are sanitized as every Markdown the server stores is: HTML tags are removed, though the text between them is kept, except a script, which goes whole. A link that isn't `http`, `https` or `mailto` is reduced to its text. Headings and lists are kept, so a screen reader can move through the policy. Markdown too complex for that can't be used: bold, italic or strikethrough more than about 1,000 times, more than 2,000 list items, quotes or footnotes, more than 32 of them inside each other, more than 2,000 lines from the first of them, or Markdown that comes out longer than 20,000 characters, since removing anything means writing the rest out again.
- A file that is byte for byte a standard privacy policy the server shipped, apart from a byte order mark or CRLF line endings, is served as the standard one. Any other file is served as the operator's privacy policy.

**A file the api can't use:** a missing or malformed `en.md` stops the api at boot, and the log names the file and what is wrong with it. English is the language read when nothing else matches, so the server can't start without it. Any other file the api can't use, such as one whose name isn't a language tag or whose front matter is malformed, is skipped with a warning in the log. Readers of its language get another language until you fix the file and restart the api.

**When you change the text:** set `updated` to the day you change it. A client uses the date to tell readers the policy changed since they last read it, so a change under the old date goes unnoticed. A text saved through the API takes the time it was saved, and saving the same text again leaves its date as it was.

## Behind a reverse proxy

The api answers only at its own names: the hosts in `BETTER_AUTH_URL`, `TRUSTED_ORIGINS` and `MEDIA_BASE_URL`, plus `localhost` and any IP address. Any other `Host` gets a 421 with the code `HOST_NOT_ALLOWED` (#977). A Socket.IO handshake is refused in Socket.IO's own way, a 403 on polling and a 400 on a websocket, with the code in the message. This stops a malicious page from reaching the server through DNS rebinding, where the page points its own domain at your server's address so that the visitor's browser treats the two as one site.

Only the hostname is compared, ignoring case, so ports don't matter. `TRUSTED_ORIGINS` entries work as they do for sign-in, with `*` and `?` as wildcards, and an entry can also be a bare name such as `scrape.example`. A `TRUSTED_ORIGINS` entry whose hostname is only wildcards, such as `*` or `*.*`, turns this check off and makes the api trust [web pages on any site](#web-pages-on-another-origin), and the api warns about it at boot. A wildcard under a domain where anyone can register a name, such as `*.duckdns.org`, gets no warning but lets those names reach the api too, so list your own name instead.

**What the proxy must do:** forward the client's `Host` unchanged. The api ignores `X-Forwarded-Host`, because a web page can set that header on its own requests.

**Request body size:** allow a request body a little over 100 MiB on the api's routes. A plugin artifact posted by upload is up to 100 MiB (#1094), and a media upload is up to 50 MiB, or less if an admin lowers it (see [Upload limits](#upload-limits)). nginx's `client_max_body_size` defaults to 1 MiB, so with it left alone an upload answers 413 from the proxy before the api sees it; set `client_max_body_size 101m;`. The extra is deliberate: an upload travels in a multipart body slightly larger than the file, so a limit of exactly 100 MiB can refuse a plugin artifact at its size limit. The api has limits of its own: a request may take up to an hour (`requestTimeout`), and a body that sends less than 64 KiB in a minute while the api is reading it is cut off, so a proxy that buffers a slow upload before it forwards it should not time out first.

**Internal callers:** Compose healthchecks and Kubernetes probes that use an IP address keep working. A scraper that targets a service name, such as `api:33334` on the [operational port](#the-operational-port), adds that name to `TRUSTED_ORIGINS` or targets an IP address.

**Under Compose:** `TRUSTED_ORIGINS` defaults to `BGE_PUBLIC_URL`. To add a name, set `TRUSTED_ORIGINS` in your `.env`. The api still answers at `BGE_PUBLIC_URL` and trusts it for sign-in, so that value needn't be repeated.

**Status of the notes below:** they come from each project's documentation. None of these setups has been run against this check, so they are likely to work but untested.

- **Traefik** keeps `Host` by default (`passHostHeader: true`), so don't turn that off.
- **Caddy** keeps `Host` when proxying over HTTP. Since 2.11 it rewrites `Host` when the upstream is HTTPS, so there add `header_up Host {hostport}`.
- **nginx** sends the upstream's name by default (`Host $proxy_host`), which the api refuses. Add `proxy_set_header Host $host;`.
- **Authentik** changes nothing as a sign-in provider, or as forward auth behind one of the proxies above. Its proxy provider sends the configured upstream as `Host`, so prefer forward auth. Otherwise add the upstream name to `TRUSTED_ORIGINS`, which leaves rejecting unknown names to the outpost.
- **Authelia** sits beside the proxy and never between the proxy and the api, so only the proxy's rule above applies. Its own nginx `proxy.conf` already sets `Host $host`. As a sign-in provider it changes nothing.
- **Keycloak** is a sign-in provider only: the browser goes to Keycloak and returns to `BETTER_AUTH_URL`, so it changes nothing here. Its own `--proxy-headers` and `--hostname` settings concern its own proxy, not this check.

## Web pages on another origin

A web page may sign in, read the api's answers and open a Socket.IO connection only from an origin the api trusts: `BETTER_AUTH_URL`'s own, and those in `TRUSTED_ORIGINS` (#1507). An origin is the scheme, the host and the port together, so `https://bge.example` and `https://bge.example:8443` are two. The web client the image serves needs nothing more when you open it at `BETTER_AUTH_URL`.

- **To serve a web client from somewhere else**, such as a CDN, add its origin to `TRUSTED_ORIGINS`, for example `https://app.example`. Its pages can then send an API key too, in `x-api-key`. A browser sends the session cookie only to the same site (`SameSite=Lax`), so a client that signs in by cookie needs an address under the same domain as the api's, such as `app.example.com` beside `bge.example.com`.
- **`localhost` is not trusted by default in production**, unlike in the Host check above. To sign in at `http://localhost:33333` on a server whose `BETTER_AUTH_URL` is another address, list it.
- **A refused connection** answers with the code `ORIGIN_NOT_ALLOWED`, a 403 on polling and a 400 on a websocket, and the api logs the origin to add.
- **A write signed in by cookie** must come from a trusted origin too (#1948). Another app under the api's domain, or on another port of the same host, counts as the same site, so a browser attaches the session cookie to what its pages send here, such as a form that submits itself. The api refuses such a request with a 403 and the code `ORIGIN_NOT_ALLOWED`, and logs the origin to add in case the page is yours. That covers every request but a read (`GET`, `HEAD` or `OPTIONS`). A write that names no page, in `Origin` or `Referer`, is refused too, unless the browser marks it as sent by the server's own page. A script that signs in by cookie should use an API key instead. Requests with an API key, or with only a bearer token, aren't checked, because a page can't make a browser add either.
- **A read from another origin** still runs, but its answer carries no `Access-Control-Allow-Origin`, so the browser keeps it from the page.
- **The grant covers the public port only.** The [operational port](#the-operational-port) sends no CORS headers to any page, so a page at a trusted origin can't read metrics, the health report or the API document from a browser on an allowed network.
- **Native apps and scripts** that use an API key or a bearer token are unaffected when they send no `Origin`, as the official app and most scripts don't. One that signs in by cookie is held to the rule for writes above, even when it sends no `Origin`. An app built on a web view, or on a framework that fills `Origin` in, is held to the same rule as a page. If its live updates fail while the rest works, the api's log names the origin to add.

## Upload limits

A media upload is checked before the api reads its file (#1251). The limits are server settings, not environment variables, so there is no variable to set. A server admin sets them with `PATCH /api/system-settings/:id`, and a change applies to the next upload, with no restart:

| Setting                 | Default      | Range        | What it limits                                                                                                                            |
| ----------------------- | ------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `maxUploadMebibytes`    | 1024 (1 GiB) | 1 to 1048576 | The largest file one upload may be, in MiB. A multipart upload is also held to 50 MiB, whichever is less; a resumable upload is not.      |
| `maxOpenUploadsPerUser` | 3            | 1 to 100     | How many uploads one user may have in progress at once. Another is refused with 409 `UPLOAD_TOO_MANY_OPEN` until one finishes or expires. |
| `uploadIdleExpiryHours` | 24           | 1 to 720     | How long an upload may wait unfinished before it expires and its bytes are removed.                                                       |

A request without a `Content-Length` is refused with 411 `UPLOAD_LENGTH_REQUIRED`, and one longer than the file limit allows, plus 64 KiB for the form around the file, with 413 `UPLOAD_TOO_LARGE`. The uploader's storage quota counts the declared size of each upload still in progress, so a user can't start more than their quota has room for.

**Where uploads wait:** the api streams each upload to a file in `.uploads`, a folder inside the media volume (`<MEDIA_LOCAL_DISK_ROOT>/.uploads`), and moves it into storage once it has arrived and passed its checks. The api and the worker create the folder at boot, and refuse to boot, naming the folder, if they can't write to it. Keep nothing else in it: no stored object can be kept there, and the worker removes files there that no upload owns. An upload's bytes in `.uploads` count toward the volume's disk use until it finishes or expires, so leave room for them: up to `maxOpenUploadsPerUser` files of up to the file limit for each user uploading at once. Every 15 minutes the worker removes expired uploads, with their files in `.uploads` and any bytes a failed upload left in storage, and files in `.uploads` that no upload owns once they are older than `uploadIdleExpiryHours`. The folder needs no backup.

**Resumable uploads:** a file too large for one request, or sent over a connection that drops, is uploaded with the [tus](https://tus.io/protocols/resumable-upload) 1.0 protocol at `/api/media-uploads` (#62). The client opens the upload there with the file's size, then sends the file in parts, each a `PATCH` request, and after a dropped connection asks how much arrived and carries on from there. Each part is one request through the reverse proxy, so the proxy's request body limit caps the size of a part, not of the file: with the `client_max_body_size 101m;` from [Behind a reverse proxy](#behind-a-reverse-proxy), a client may send parts of up to 100 MiB, and with nginx's 1 MiB default, every part over 1 MiB is refused with 413 by the proxy. Each part also counts toward the api's rate limit (`THROTTLE_LIMIT` requests per route per `THROTTLE_TTL_MS`, 20 a minute by default), so a client sending parts faster than that is refused with 429, whatever their size, and must wait as long as `Retry-After` says before it carries on. The larger the parts, the fewer requests a file takes: at the default limit, parts of 5 MiB move at most 100 MiB a minute, and parts of 100 MiB about 2 GiB. A client should send parts as large as the proxy allows, or the operator can raise `THROTTLE_LIMIT`. An upload in progress counts as one of the user's `maxOpenUploadsPerUser`, and each part it receives renews its `uploadIdleExpiryHours`.

While an upload is in progress, every part of it must reach the same api instance: the api keeps the lock that stops two parts of one upload from being written at once in its own memory. Run one api instance, or route each upload to one instance (sticky sessions on the client's address or cookie). The upload itself is kept in the database and in `.uploads`, not in the instance, so an upload whose instance restarted can be resumed on any instance that mounts the same media volume.

## The operational port

The api listens on a second port, `OPERATIONAL_PORT` (default 33334), for an operator's tools (#1511). It must differ from `PORT`; the api refuses to start when the two are the same. The operational port answers:

- `/metrics`, the Prometheus metrics, in the Prometheus text format;
- `/health`, the full health report;
- the API document: its page at `/docs`, as JSON at `/docs/json` and as YAML at `/docs/yaml`. The api builds it on the first request for it, not at start. If it can't, or better-auth's part of it takes longer than 10 seconds, that request gets a 503 with the code `API_DOCUMENT_UNAVAILABLE`, the api logs why, and the next request tries again;
- `/health/live` and `/health/ready`, the probes, which the public port answers too. The public port's `/health/ready` carries its status only; this port's carries the full report.

Every other path answers 404 with the code `ROUTE_NOT_FOUND`, as an unknown route does. The public port answers 404 in the same way to `/health` itself, `/metrics` and `/docs`, so no one can read them through the public port.

**Who may reach it:** `OPERATIONAL_SOURCES` lists the addresses allowed, as comma-separated CIDR ranges. Naming any replaces the default, which is loopback, the private ranges, unique-local IPv6 and link-local addresses: `127.0.0.0/8, ::1/128, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7, 169.254.0.0/16, fe80::/10`. An IPv4 address that reaches the api as IPv6 (`::ffff:10.0.0.5`) counts as the IPv4 address. A connection from anywhere else gets a 403 with the code `OPERATIONAL_SOURCE_NOT_ALLOWED` on every path, and the api logs the address. An entry that isn't a CIDR range stops the api at start, naming the entry.

The check reads only the address the connection comes from. It never reads `X-Forwarded-For` or any other forwarded header, because the client writes those and could name an allowed address. So a proxy in front of this port makes every request come from the proxy's address: don't route the operational port through your public reverse proxy. The [Host check](#behind-a-reverse-proxy) applies on this port too, so a scraper that targets a service name adds that name to `TRUSTED_ORIGINS` or targets an IP address.

The api listens on this port on every interface, as it does on the public port. What keeps it private is the list above and not publishing it.

**Scraping the metrics:** point a Prometheus scrape job at the operational port. Prometheus reads `/metrics` by default, over plain HTTP:

```yaml
scrape_configs:
  - job_name: bge-api
    static_configs:
      - targets: ['10.0.0.5:33334']
```

Replace `10.0.0.5` with the api's address as Prometheus reaches it. Prometheus must reach it from an address in `OPERATIONAL_SOURCES`, and a target written as a name rather than an IP address must be in `TRUSTED_ORIGINS`, for the Host check.

**Under Compose:** the split profile doesn't publish the operational port. Another container on the Compose network reaches it at `api:33334` (add `api` to `TRUSTED_ORIGINS`, for the Host check). To scrape it from the host, add it to the api's `ports`, on loopback only:

```yaml
services:
  api:
    ports:
      - 127.0.0.1:33334:33334
```

Don't publish it on every interface. Docker can hand the api a connection from its own bridge address instead of the client's, and that address is in a private range, which the default list allows.

**Under Kubernetes:** probe the public port, or the operational port, where the readiness answer carries each dependency's detail. A Prometheus that scrapes pods reaches each pod's IP at 33334, and pod and node addresses are usually in a private range. If yours aren't, as on a cluster that uses `100.64.0.0/10`, set `OPERATIONAL_SOURCES` to include them. Don't add the operational port to a Service that an Ingress or a load balancer exposes.

```yaml
containers:
  - name: api
    ports:
      - name: http
        containerPort: 33333
      - name: operational
        containerPort: 33334
    livenessProbe:
      httpGet:
        path: /health/live
        port: http
    readinessProbe:
      httpGet:
        path: /health/ready
        port: http
```

**Behind a cloud load balancer:** a Google Cloud load balancer checks a backend from Google's own public addresses (such as `35.191.0.0/16` and `130.211.0.0/22`), on the port it sends traffic to. Point its health check at `/health/ready` on the public port.

## Storage

Two directories hold state that must outlive a container:

- **`/var/lib/bge/media`** is where media is stored (the production default of `MEDIA_LOCAL_DISK_ROOT`, which staging has no default for). The api and the worker both read and write it, so they need the same volume: `ReadWriteMany` in Kubernetes. The api and the worker refuse to boot when it is missing, rather than write where nobody provisioned storage.
- **`/var/lib/bge/plugins`** holds the plugins the api installs (`PLUGINS_ROOT`), one directory per plugin artifact, `<slug>/<sha256>/`. At boot and then every hour, the api removes each such directory that nothing needs once it is an hour old: no installed plugin or staged update uses it, no received plugin artifact is waiting in it to be installed, and no running process has it loaded. It also removes upload scratch under `.incoming/` once that is an hour old. Keep nothing else in this directory, and back it up and restore it together with the database, which records what each directory is for. If the database holds no plugin at all, as when the api is pointed by mistake at a new, empty database, the api removes none of these directories and logs a warning instead. So a server that has never installed a plugin keeps the directories of the plugin artifacts it has received, even after they expire, until its first install.
- **The coordinator reads `/var/lib/bge/plugins` too.** It loads the data-gateway plugins and serves them to `gateway-worker`, while the api loads every other kind (#1083). The coordinator mounts the same volume as the api, at the path its `PLUGINS_ROOT` names: `ReadWriteMany` in Kubernetes, which the coordinator can mount read-only, since only the api writes there. The coordinator loads plugins only as it boots, so a data-gateway plugin that is installed, reinstalled or updated, or switched on while the coordinator hasn't loaded it, is served once the coordinator restarts. Until then, connecting its DataGateway answers that the coordinator must be restarted. It runs each one in a child process of its own, which reads only that plugin's directory and opens no network connection, and which it starts again after a crash ([ADR 0010](adr/0010-plugins-run-in-a-child-process-without-network-access.md), #197). That needs Node.js 25 or later, which the image has, and a plugins root whose real path holds no `*`, which Node's permission model would read as a wildcard: the coordinator refuses to boot on one, with the code `PLUGINS_ROOT_WILDCARD`. The heap cap counts JavaScript objects only: a plugin's other memory is bounded only by a memory limit you set on the coordinator's container, which `compose.yaml` doesn't set.

The image creates both, owned by `node`, so a new named volume mounted on either starts out writable by the role. In Kubernetes, set `fsGroup: 1000` so a mounted volume is too. Without a volume, writes land in the container and are lost with it.

## The split profile

`compose.yaml` runs each role in a container of its own, with Postgres 17, Redis 7 (the versions the e2e suite tests against) and both DataGateways:

```sh
docker compose --profile split up --build
```

- **Secrets** come from the shell, or from a `.env` file beside `compose.yaml`, which Compose reads for interpolation only. Set `BETTER_AUTH_SECRET` and `DATA_ENCRYPTION_KEY`, and the DataGateways' credentials for search. In a development checkout, that `.env` is the development one.
- **A release built from its source** has to be told which one it is, because the build can't see git's tags. After checking out `v0.5.0`, run `BGE_BUILD_VERSION=0.5.0 docker compose --profile split up --build`. Otherwise it calls itself `0.5.1-dev`, and refuses a plugin made for exactly `0.5.0` (#2076). Set it on the command line and not in `.env`, where it would go on naming that release after the next checkout.
- **The roles start together.** The api migrates and seeds an empty database while the others log that they are waiting, then they boot ([BOOTSTRAP.md](BOOTSTRAP.md)).
- **The api** is on `http://localhost:33333`, and so is the web client: open that address in a browser. It is published on the host's loopback interface only: the first account to sign up becomes the owner, so a new deployment starts out unreachable from other machines. Once the owner has signed up, `BGE_BIND_ADDRESS` opens it, as `0.0.0.0` for every IPv4 interface or one interface's address. `BGE_PORT` changes the port. `BGE_PUBLIC_URL` sets the URL the api trusts for sign-in and the base of the media links it signs, which defaults to the one above; set it, without a trailing slash, whenever clients reach the api at another URL, including after changing `BGE_PORT`.
- **Postgres and Redis** keep their data in the `postgres` and `redis` volumes, which `docker compose down` leaves in place and `down --volumes` deletes. Redis holds the job queues and the sign-in sessions, so it logs each write and flushes the log every second (append-only persistence), as BullMQ advises. It has no memory limit, and if you give it one, keep the eviction policy `noeviction`: the job queues share it, and BullMQ needs it. What bounds the cache is each entry's TTL: the one its write sets, or else `CACHE_TTL` milliseconds in the api (five minutes unless set).
- **Published images** replace the local builds through `BGE_IMAGE`, `BGE_BOARDGAMEGEEK_GATEWAY_IMAGE` and `BGE_IGDB_GATEWAY_IMAGE`, such as `ghcr.io/boardgamesempire/bge:edge` (see [Published images](#published-images)). Fetch them with `docker compose --profile split pull`, then start them with `up` and no `--build`, which would build the checkout under their names instead.

Search goes through the coordinator to the DataGateways registered with the api, and a new deployment has none: it adds the ones it wants (#194). The first account to sign up becomes the owner. Sign up, then register each DataGateway once as that account:

```http
POST /api/data-gateways
Content-Type: application/json

{ "name": "BoardGameGeek", "connectionUrl": "boardgamegeek-gateway", "connectionPort": 50053, "authType": "None" }
```

The IGDB gateway is `igdb-gateway` on port 50054.

## Shutdown

On `SIGTERM` each role closes its application, flushes its telemetry, and exits. The api stops taking connections on its operational port as it starts to close, then closes its public port. A connection held open between requests, such as a scraper's keep-alive connection, is closed and not waited for. A request still running on the operational port is waited for only until the api has closed, then cut off. A role registers those handlers once its bootstrap is done. The role's process is PID 1 in its container, and PID 1 ignores a signal it has no handler for, so a container stopped before then stops only at the kill timeout. The split profile sets `init: true`, which puts an init process in front of the role and lets the signal end it at once. In Kubernetes, the pod's grace period applies.

## Upgrades and rollback

Migrations are forward only. A newer build's api migrates at its boot, and an older build over a newer schema warns and boots without running its seeds ([BOOTSTRAP.md](BOOTSTRAP.md), "Forward only"). Whether an older build is safe over newer data, queued jobs and caches is #597.

A role or a Compose service can be renamed between builds, as `gateway-fetch` was to `gateway-worker` (#702). Upgrading or rolling back across a rename takes two steps:

- **Change `BGE_ROLES` in the same update as the image.** An image refuses a role name it doesn't know, so a container with the other build's name stops at once. `compose.yaml` sets the names itself: update it together with the images.
- **Under Compose, remove the container of the old service.** Compose only warns about it, and it keeps running the old image and taking jobs from the same queues. `--remove-orphans` removes it as the rest start:

  ```sh
  docker compose --profile split up --remove-orphans
  ```

  Add `--build` when you build the images from the checkout. Keep `--profile split`: without it, the command removes the old container but starts only Postgres and Redis.
