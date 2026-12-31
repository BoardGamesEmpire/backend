// `bge-version` is written by this project's `generate` target, and NOT
// committed. Nx runs `generate` before a typecheck, test or build of anything
// that imports this library, so the file exists by the time one compiles. If your
// editor needs it sooner, this writes it directly:
// `npm run nx -- run @board-games-empire/version:generate`.
export { BGE_VERSION } from './lib/generated/bge-version';
export { serverVersion } from './lib/server-version';
