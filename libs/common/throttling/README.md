# throttling

The tiered rate limits a route can opt into: a limit per source IP and a separate limit per signed-in user, with `@UserAndIpThrottle` (#45, #49). The api app registers both named throttlers in `ThrottlerModule`.

## Running unit tests

Run `npm run nx test throttling` to execute the unit tests via [Jest](https://jestjs.io).
