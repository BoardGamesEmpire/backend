import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../../../../..');
const ROOTS = ['apps', 'libs'];
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'out-tsc']);
const GATEWAYS = join('apps', 'api', 'src', 'app', 'gateways') + sep;

/**
 * Non-gateway files that may reference socket.io, each with the reason. A new
 * importer is a decision to make here, not a line to add: anything holding a
 * socket.io `Server`, `Namespace` or `Socket` can emit to any room, around the
 * check that decides who may be in it (#1533).
 */
const ALLOWED_OUTSIDE_GATEWAYS: ReadonlyMap<string, string> = new Map([
  [
    join('apps', 'api', 'src', 'app', 'adapters', 'redis-io.adapter.ts'),
    'infrastructure: it creates the server, taking its ServerOptions, and emits to no room',
  ],
  [
    join('libs', 'api', 'actor-context-transport', 'src', 'lib', 'services', 'ws-actor-scope.service.ts'),
    'takes a Socket to read the frame actor from its data, and emits nothing',
  ],
  [
    join('libs', 'common', 'live-emitter', 'src', 'lib', 'caught-emitter.ts'),
    "the worker processes' emitter, held only by their LIVE_PUBLISHER: the lib's index does not export it (#1538)",
  ],
]);

/**
 * A module specifier of socket.io or one of its subpaths, or of a package in
 * the `@socket.io/` scope, in an import, re-export, dynamic import or require.
 * The scope holds the adapters and emitters, and an emitter can emit to any
 * room without a server (#1538). `socket.io-client` has a hyphen after the
 * name, so it is not matched, and neither is a string that only happens to
 * read `'socket.io'`, such as a route name.
 */
const SOCKET_IO_SPECIFIER = /\b(?:from|import|require)\s*\(?\s*['"](?:socket\.io(?:\/[^'"]*)?|@socket\.io\/[^'"]+)['"]/;

function* sourceFiles(directory: string): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) {
        yield* sourceFiles(join(directory, entry.name));
      }

      continue;
    }

    if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      yield join(directory, entry.name);
    }
  }
}

/**
 * Whether the file reaches socket.io: through any import form of the module or
 * a subpath, or by injecting the server with Nest's decorator, which needs no
 * import of its own.
 */
function referencesSocketIo(source: string): boolean {
  return source.includes('@WebSocketServer(') || SOCKET_IO_SPECIFIER.test(source);
}

/**
 * Only the gateways and the listed infrastructure reference socket.io, so no
 * feature code can emit around the publisher (#1533). A live topic's frames
 * are emitted to its room by the publisher, which the live gateway hands its
 * namespace. A feature that held the server, a namespace or a socket could
 * emit to a room itself, around the check that decides who may be in it.
 */
describe('socket.io references', () => {
  it('only the gateways and the listed infrastructure reference socket.io: no feature code can emit around the publisher (#1533)', () => {
    const referencing = ROOTS.flatMap((root) => [...sourceFiles(join(REPO_ROOT, root))])
      .filter((file) => referencesSocketIo(readFileSync(file, 'utf8')))
      .map((file) => relative(REPO_ROOT, file));

    // Guards the walk itself: it must still reach a gateway and each listed
    // file, or the pin could pass by finding nothing, and a stale allowlist
    // entry is dropped rather than left to excuse a later importer.
    expect(referencing).toContain(join(GATEWAYS, 'game', 'search.gateway.ts'));
    expect(referencing).toEqual(expect.arrayContaining([...ALLOWED_OUTSIDE_GATEWAYS.keys()]));

    expect(referencing.filter((file) => !file.startsWith(GATEWAYS) && !ALLOWED_OUTSIDE_GATEWAYS.has(file))).toEqual([]);
  });

  it.each([
    ["import * as io from 'socket.io'", "import * as io from 'socket.io';"],
    ["import io, { Server } from 'socket.io'", "import io, { Server } from 'socket.io';"],
    ['a type import', "import type { Namespace } from 'socket.io';"],
    ['a multi-line import with a comment in the braces', "import {\n  // the server\n  Server,\n} from 'socket.io';"],
    ["export { Server } from 'socket.io'", "export { Server } from 'socket.io';"],
    ["export * from 'socket.io'", "export * from 'socket.io';"],
    ['a dynamic import', "type S = import('socket.io').Server;"],
    ['a require', "const io = require('socket.io');"],
    ['a subpath', "import { Namespace } from 'socket.io/dist/namespace';"],
    ['an emitter of the @socket.io scope', "import { Emitter } from '@socket.io/redis-streams-emitter';"],
    [
      'a subpath of the @socket.io scope',
      "import { MessageType } from '@socket.io/redis-streams-emitter/dist/adapter-types';",
    ],
    ['an injected server', '@WebSocketServer()\nserver!: unknown;'],
  ])('sees %s', (_, source) => {
    expect(referencesSocketIo(source)).toBe(true);
  });

  it.each([
    ["socket.io-client's import", "import { io } from 'socket.io-client';"],
    ["a route named 'socket.io'", "const routes = ['socket.io'];"],
    ['a path in a comment', '// engine.io answers /socket.io/ ahead of Express.'],
  ])('leaves %s alone', (_, source) => {
    expect(referencesSocketIo(source)).toBe(false);
  });
});
