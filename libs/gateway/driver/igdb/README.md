# gateway-driver-igdb

IGDB's DataGateway driver as a library (#1082). The IGDB gateway app hosts it
as a remote DataGateway, and a plugin DataGateway will load the same code
(#1084).

It has no Nest dependency, imports none of the server's own packages, and
reaches IGDB and Twitch only through the `UpstreamFetch` it is handed.
`src/lib/plugin-safety.spec.ts` holds it to that.

Its client writes IGDB's queries as apicalypse 1.x did, so IGDB is asked
exactly what it was asked before. It replaced `igdb-api-node`, whose
`apicalypse` sent requests through `axios`, which plugin static analysis
rejects. The token endpoint stays a parameter, so the gateway app keeps
`IGDB_TOKEN_URL`.

## Pacing

IGDB [allows](https://api-docs.igdb.com/#rate-limits) 4 requests a second, and
8 open at once. The driver asks a budget before each query, so it stays inside
both rather than finding out by a 429 (#1006). `src/lib/igdb-budget.ts` holds
the numbers, and `@boardgamesempire/gateway-pacing` does the counting.

- At most 4 queries go out in any 1.1 seconds, 1 of them kept for live calls.
  The extra 100 ms is for queries that arrive closer together than they left.
- At most 8 queries are open at once, 2 of them kept for live calls.
- A live call waits up to 5 seconds for room. A background call is answered at
  once.

A call that finds no room answers `RESULT_STATUS_RATE_LIMITED`, with how long
to wait. After a 429, no query goes out for a second. Token requests go to
Twitch and aren't counted.

Each driver counts only its own queries, and starts from nothing when it is
created.

## The `testing` export

`@bge/gateway-driver-igdb/testing` (`src/testing.ts`) gives the IGDB plugin's
test entry `igdbFixtureFetch` and the name of the folder its fixtures take
(#1084). It stays out of the main entry so the shipped plugin never carries it.

## Parity and recording

`igdb.parity.spec.ts` holds the driver to golden outputs recorded from the
IGDB gateway app before its code moved here, over the upstream fixtures in
`src/testing/fixtures`. A fixture is named by its endpoint and a hash of its
query's clauses (`igdbFixtureKey`); each query sits beside its answer in a
`.apicalypse` file.

- To record the goldens again from the driver, run the parity spec with
  `BGE_RECORD_GOLDEN=true`, then review the diff.
- To record IGDB's answers again too, add `BGE_RECORD_UPSTREAM=true`,
  `IGDB_CLIENT_ID` and `IGDB_CLIENT_SECRET`, and record the goldens in the
  same run. IGDB answers a query with no sort, such as a search's, in
  no fixed order, so new answers can reorder a golden. The driver asks IGDB
  itself, through `createRecordingFetch`; the token's answer is never kept.
  #614's stubbed upstreams can reuse the fixtures.

## Running unit tests

Run `npm run nx -- test gateway-driver-igdb`.
