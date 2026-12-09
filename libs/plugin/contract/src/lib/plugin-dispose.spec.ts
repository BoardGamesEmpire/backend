import { PLUGIN_DISPOSE_TIMEOUT_MS } from './plugin-dispose.js';

describe('PLUGIN_DISPOSE_TIMEOUT_MS', () => {
  it('is the 10 second bound plugin authors are told to expect (#1686)', () => {
    expect(PLUGIN_DISPOSE_TIMEOUT_MS).toBe(10_000);
  });
});
