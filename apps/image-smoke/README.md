# Image smoke suite

Tests the images, not a checkout (#600). It runs the BGE image and both DataGateway images as `compose.yaml`'s split profile, and drives them from outside, as a self-hoster's clients do:

- a first boot on an empty database, with every role up;
- both gateway images healthy, without real credentials;
- a sign-up and a sign-in;
- a server version that matches the image's label;
- a search and an import through a stub gateway (`apps/stub-gateway`), over HTTP and Socket.IO;
- the bundled web client in headless Chromium;
- a shutdown in which every role and gateway exits 0, with no error logged on the way.

CI runs it once per platform (`.github/workflows/ci.yml`, the `image-smoke` job). On a pull request it tests images the job builds itself. On `master` it tests the digests the `build-push` job pushed, pulled back from the registry, and the `publish` job tags exactly those, so what is published is what was tested.

## Running it

From the repository root, build the images, install Chromium once, then run the `smoke` target:

```sh
docker compose --profile split build
npx playwright install --only-shell chromium
npx nx run @boardgamesempire/image-smoke:smoke
```

`BGE_IMAGE`, `BGE_BOARDGAMEGEEK_GATEWAY_IMAGE` and `BGE_IGDB_GATEWAY_IMAGE` name other images to test, as they do for Compose. The suite builds the stub gateway's image itself, on top of the BGE image it is testing (`apps/stub-gateway/Dockerfile`).

The stack runs as the Compose project `bge-image-smoke`, with a database of its own and secrets generated for the run. Apart from the images above, nothing in your shell or your `.env` reaches it: the variables `compose.yaml` reads come from the run's settings alone. It publishes the api on a free loopback port, so it runs beside a stack of your own. Each run starts from an empty database.

To run it twice at once, from two worktrees, say, name another project for one of the runs in `BGE_SMOKE_PROJECT`: `bge-image-smoke-` and lowercase letters, digits and dashes, such as `bge-image-smoke-2`. The project names everything a run leaves: its containers and volumes, the stub gateway's image, and its files. A run starts by removing its project's containers and volumes, so the suite refuses any other name, such as `bge`, the project `compose.yaml` runs as.

## When it fails

- Each container's output is in `apps/image-smoke/test-output/<project>/logs/`, with the run's settings beside it in `stack.env`. CI prints the logs.
- `BGE_SMOKE_KEEP=true` leaves the stack running at the end, skipping the shutdown steps that would stop it, and prints the command that removes it.
- The suite's own helpers have unit tests, which run with every other project's `test`. The suite has its own Jest config, `jest.smoke.config.cts`, so no `test` target runs it, and its target is named `smoke`, not `e2e`: the CI e2e job runs every affected `e2e` target, with no images.
