import { createRefusalLog, MAX_LOGGED_REFUSALS } from './refusal-log';

// A plugin retrying a refused host or emitting an undeclared event in a loop
// must not flood the server log, and one trying a new value on every call
// must not grow the set without bound (#67).
describe('createRefusalLog (#67)', () => {
  let warn: jest.Mock<void, [string]>;
  let log: ReturnType<typeof createRefusalLog>;

  beforeEach(() => {
    warn = jest.fn();
    log = createRefusalLog('bgg-sync', warn);
  });

  it('logs a refusal the first time its key is seen, and never again (#67)', () => {
    log('undeclared_host\nevil.example.com', () => 'refused evil.example.com');
    log('undeclared_host\nevil.example.com', () => 'refused evil.example.com');

    expect(warn.mock.calls).toEqual([['refused evil.example.com; logged once']]);
  });

  it('builds the line only when it logs it (#67)', () => {
    const line = jest.fn(() => 'refused');

    log('a', line);
    log('a', line);

    expect(line).toHaveBeenCalledTimes(1);
  });

  it(`stops logging after ${MAX_LOGGED_REFUSALS} distinct refusals, saying so once (#67)`, () => {
    for (let i = 0; i < MAX_LOGGED_REFUSALS + 5; i += 1) {
      log(`key-${i}`, () => `refused ${i}`);
    }

    expect(warn).toHaveBeenCalledTimes(MAX_LOGGED_REFUSALS + 1);
    expect(warn.mock.calls.at(-1)?.[0]).toContain("Plugin 'bgg-sync'");
    expect(warn.mock.calls.at(-1)?.[0]).toContain('not logged');
  });
});
