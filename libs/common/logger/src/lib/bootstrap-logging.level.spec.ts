import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LoggerOptions, Logger as PinoInstance, TransportTargetOptions } from 'pino';
import pino from 'pino';
import { buildBasePinoOptions } from './base-pino.options';
import { bootstrapLogging } from './bootstrap-logging';
import { logTap } from './log-tap';

/**
 * The options as built, each transport target's level included, with the
 * target's output sent to `file` in place of stdout.
 */
function writingTo(file: string, options: LoggerOptions): LoggerOptions {
  const { targets } = options.transport as { targets: TransportTargetOptions[] };

  return {
    ...options,
    transport: {
      targets: targets.map((target) => ({ ...target, options: { ...target.options, destination: file } })),
    },
  };
}

/** Ends the logger's transport thread, resolving once what it was sent is written. */
function close(logger: PinoInstance): Promise<void> {
  const stream = (logger as unknown as Record<symbol, NodeJS.WritableStream>)[pino.symbols.streamSym];

  return new Promise((resolve) => {
    stream.once('close', resolve);
    stream.end();
  });
}

// Following a live server log raises the process's level while it runs. That
// has to reach the loggers already made from this one, and must not change what
// the process writes to stdout. Apart from `bootstrap-logging.spec.ts`, which
// mocks pino, because both are properties of pino and its transport thread.
describe('a raised level, over a real transport (#876)', () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'bge-log-level-'));
  });

  afterEach(() => rmSync(directory, { force: true, recursive: true }));

  describe.each([
    ['pino/file', { isTTY: false }],
    ['pino-pretty', { isTTY: true }],
  ])('with the %s target', (_, stdout) => {
    it.each(['info', 'error', 'silent'])(
      "raising the logger's level reaches children made before it, and stdout keeps its own level of %s (#876)",
      async (configured) => {
        const file = join(directory, 'stdout.log');
        const options = writingTo(file, buildBasePinoOptions({ LOG_LEVEL: configured }, stdout));
        const logger = bootstrapLogging({ serviceName: 'bge-test' }, options);
        // Both made before anyone follows: a service's logger, and pino-http's,
        // which is a child given options.
        const service = logger.child({ context: 'early' });
        const requests = logger.child({}, { serializers: {} });
        const tapped: string[] = [];
        const detach = logTap.attach((line) => tapped.push(line));

        logger.level = 'debug';
        service.debug('debug from a service');
        requests.debug('debug from a request');
        service.info('an info line');
        service.error('an error line');
        detach();
        await close(logger);

        const written = readFileSync(file, 'utf8');
        expect(tapped.join('')).toContain('debug from a service');
        expect(tapped.join('')).toContain('debug from a request');
        expect(written).not.toContain('debug from');
        expect(written.includes('an info line')).toBe(configured === 'info');
        expect(written.includes('an error line')).toBe(configured !== 'silent');
      },
    );
  });
});
