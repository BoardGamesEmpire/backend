import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const GATEWAY_FILE = /\.gateway\.ts$/;

/** Every gateway source under this folder, so a new one is checked without being listed. */
const gateways = readdirSync(__dirname, { recursive: true, encoding: 'utf8' }).filter((file) =>
  GATEWAY_FILE.test(file),
);

/**
 * `RedisIoAdapter` sets one CORS policy for the Socket.IO server and drops a
 * gateway's own (#1507). One written on a gateway would look as if it applied.
 */
describe('the gateways', () => {
  // `readdirSync` names them with the platform's separator, so the expected
  // paths are joined the same way (#1507).
  it('are found, so the check below covers them (#1507)', () => {
    expect(gateways).toEqual(
      expect.arrayContaining([join('game', 'search.gateway.ts'), join('live', 'live.gateway.ts')]),
    );
  });

  it.each(gateways)('%s sets no CORS options of its own (#1507)', (file) => {
    expect(readFileSync(join(__dirname, file), 'utf8')).not.toMatch(/\bcors\s*:/);
  });
});
