#!/usr/bin/env node
import { existsSync } from 'node:fs';

// npm links a command only when its file is there at install time, and a
// checkout installs before anything is built. So the command is this file,
// which is always there, and it runs the built CLI (#1873).
const built = new URL('../dist/bin/bge-plugin.js', import.meta.url);

if (existsSync(built)) {
  await import(built.href);
} else {
  process.stderr.write(
    'bge-plugin is not built yet. From the repository root, run: npm run nx -- build plugin-toolkit\n',
  );
  process.exitCode = 1;
}
