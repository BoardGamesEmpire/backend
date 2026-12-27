import { LogTap } from './log-tap';

const LINE = '{"level":30,"msg":"a line"}\n';

describe('LogTap (#876)', () => {
  let tap: LogTap;

  beforeEach(() => {
    tap = new LogTap();
  });

  it('answers the line unchanged with no listener', () => {
    expect(tap.write(LINE)).toBe(LINE);
  });

  it('hands the listener each line', () => {
    const listener = jest.fn();
    tap.attach(listener);

    expect(tap.write(LINE)).toBe(LINE);
    tap.write('another\n');

    expect(listener.mock.calls).toEqual([[LINE], ['another\n']]);
  });

  // The hook's answer is what pino writes, so a throw here would lose the line
  // and reach whoever logged it.
  it('a listener that throws does not stop the line', () => {
    tap.attach(() => {
      throw new Error('listener failed');
    });

    expect(tap.write(LINE)).toBe(LINE);
  });

  it('refuses a second listener', () => {
    const first = jest.fn();
    tap.attach(first);

    expect(() => tap.attach(jest.fn())).toThrow('already has a listener');

    tap.write(LINE);
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('stops after detach', () => {
    const listener = jest.fn();
    const detach = tap.attach(listener);

    detach();
    tap.write(LINE);

    expect(listener).not.toHaveBeenCalled();
  });

  it('leaves a later listener attached when an earlier one detaches again', () => {
    const detach = tap.attach(jest.fn());
    detach();
    const later = jest.fn();
    tap.attach(later);

    detach();
    tap.write(LINE);

    expect(later).toHaveBeenCalledWith(LINE);
  });
});
