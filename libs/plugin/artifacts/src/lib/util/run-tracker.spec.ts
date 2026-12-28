import { RunTracker } from './run-tracker';

const held = () => {
  let release: (value: string) => void = () => undefined;
  const run = new Promise<string>((resolve) => {
    release = resolve;
  });

  return { run, release: () => release('done') };
};

describe('RunTracker', () => {
  afterEach(() => jest.useRealTimers());

  it('is busy while a run is in flight, and hands back what it answered', async () => {
    const tracker = new RunTracker();
    const { run, release } = held();

    const tracked = tracker.track(run);
    expect(tracker.busy).toBe(true);

    release();

    await expect(tracked).resolves.toBe('done');
    expect(tracker.busy).toBe(false);
  });

  it('is no longer busy with a run that failed', async () => {
    const tracker = new RunTracker();

    await expect(tracker.track(Promise.reject(new Error('refused')))).rejects.toThrow('refused');

    expect(tracker.busy).toBe(false);
  });

  it('waits for the runs in flight once told to stop', async () => {
    const tracker = new RunTracker();
    const { run, release } = held();
    const tracked = tracker.track(run);
    let outcome: string | undefined;

    const stopped = tracker.stop(5_000).then((result) => {
      outcome = result;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(tracker.stopping).toBe(true);
    expect(outcome).toBeUndefined();

    release();
    await Promise.all([stopped, tracked]);

    expect(outcome).toBe('finished');
  });

  it('gives up on a run that outlasts the wait', async () => {
    jest.useFakeTimers();
    const tracker = new RunTracker();
    const { run, release } = held();
    const tracked = tracker.track(run);

    const stopped = tracker.stop(5_000);
    await jest.advanceTimersByTimeAsync(5_000);

    await expect(stopped).resolves.toBe('abandoned');

    release();
    await tracked;
  });

  it('stops at once when nothing is running', async () => {
    const tracker = new RunTracker();

    await expect(tracker.stop(5_000)).resolves.toBe('finished');
    expect(tracker.stopping).toBe(true);
  });
});
