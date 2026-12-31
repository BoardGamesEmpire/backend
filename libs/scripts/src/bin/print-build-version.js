#!/usr/bin/env node
'use strict';
/**
 * Entrypoint for build-push and image-smoke in ci.yml (#2076): prints the
 * server version a build of this commit reports, `X.Y.Z` at a release and
 * `X.Y.(Z+1)-edge.<n>` after one, and nothing else:
 *
 *   version="$(node libs/scripts/src/bin/print-build-version.js)"
 *
 * CI passes it to each image build as `VERSION`, which stamps it into the build
 * and labels the image with it. The rules are in `server-version/history.js`.
 */
const path = require('node:path');

const { versionAtHead } = require('../server-version/history');

const workspaceRoot = path.resolve(__dirname, '..', '..', '..', '..');

try {
  console.log(versionAtHead({ cwd: workspaceRoot }));
} catch (error) {
  console.error(`print-build-version: ${error.message}.`);
  process.exitCode = 1;
}
