import type { LoggerService } from '@nestjs/common';
import { Listeners } from './listeners';

describe('Listeners (#197)', () => {
  const logger = (): jest.Mocked<Pick<LoggerService, 'error'>> => ({ error: jest.fn() });

  it('tells every listener added, in the order they were added', () => {
    const heard: string[] = [];
    const listeners = new Listeners<number>(logger(), (seq) => `pong ${seq}`);
    listeners.add((seq) => heard.push(`first:${seq}`));
    listeners.add((seq) => heard.push(`second:${seq}`));

    listeners.tell(7);

    expect(heard).toEqual(['first:7', 'second:7']);
  });

  it('stops telling a listener once the function add returned is called', () => {
    const heard: number[] = [];
    const listeners = new Listeners<number>(logger(), () => 'unused');
    const stop = listeners.add((seq) => heard.push(seq));

    listeners.tell(1);
    stop();
    listeners.tell(2);

    expect(heard).toEqual([1]);
  });

  it('logs a listener that throws, in its own words, and still tells the others', () => {
    const log = logger();
    const heard: string[] = [];
    const listeners = new Listeners<string>(log, (slug) => `A listener for the refresh of plugin '${slug}' failed`);
    listeners.add(() => {
      throw new Error('push failed');
    });
    listeners.add((slug) => heard.push(slug));

    expect(() => listeners.tell('acme.demo-sink')).not.toThrow();

    expect(heard).toEqual(['acme.demo-sink']);
    expect(log.error).toHaveBeenCalledWith(
      "A listener for the refresh of plugin 'acme.demo-sink' failed: push failed",
      expect.stringContaining('push failed'),
    );
  });

  it('tells only the listeners there were when it began, whatever a listener adds or stops', () => {
    const heard: string[] = [];
    const listeners = new Listeners<number>(logger(), () => 'unused');
    let stopSecond = (): void => undefined;
    listeners.add(() => {
      heard.push('first');
      stopSecond();
      listeners.add(() => heard.push('added during'));
    });
    stopSecond = listeners.add(() => heard.push('second'));

    listeners.tell(1);

    expect(heard).toEqual(['first', 'second']);
  });
});
