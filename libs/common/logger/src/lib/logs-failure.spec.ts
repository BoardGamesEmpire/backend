import type { LoggerService } from '@nestjs/common';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, EventEmitterModule, OnEvent } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { Logger as NestjsPinoLogger, PinoLogger } from 'nestjs-pino';
import { Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import pino from 'pino';
import { LogsFailure } from './logs-failure';

class ShareCreated {
  constructor(readonly after: { readonly id: string }) {}
}

class RoleChanged {
  constructor(readonly role: string) {}
}

@Injectable()
class ShareListener {
  failure: unknown = null;
  readonly told: string[] = [];

  @OnEvent('share.created', { async: true })
  @LogsFailure(({ after }: ShareCreated) => `Failed to notify on ShareCreated shareId=${after.id}`)
  async onCreated({ after }: ShareCreated): Promise<void> {
    await this.tell(after.id);
  }

  async onOccurrence(event: ShareCreated): Promise<void> {
    await this.tellAudience(event, 'Confirmed');
  }

  /** Throws before its first await, as a handler's own setup code would. */
  @LogsFailure(({ after }: ShareCreated) => `Failed before the first await shareId=${after.id}`)
  async throwsAtOnce(_event: ShareCreated): Promise<void> {
    throw this.failure;
  }

  private async tell(message: string): Promise<void> {
    await Promise.resolve();

    if (this.failure !== null) {
      throw this.failure;
    }

    this.told.push(message);
  }

  @LogsFailure(({ after }: ShareCreated, type: string) => `Failed to notify ${type} shareId=${after.id}`)
  private async tellAudience(event: ShareCreated, type: string, audience: () => string = () => 'all'): Promise<void> {
    await this.tell(`${type} ${event.after.id} ${audience()}`);
  }
}

describe('LogsFailure', () => {
  const event = new ShareCreated({ id: 'share-1' });
  const boom = new Error('boom');

  afterEach(() => jest.restoreAllMocks());

  describe('on a method called directly', () => {
    let error: jest.SpyInstance;
    let listener: ShareListener;

    beforeEach(() => {
      error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      listener = new ShareListener();
    });

    it("logs what failed with the error's message and stack, and resolves to undefined (#2081)", async () => {
      listener.failure = boom;

      await expect(listener.onCreated(event)).resolves.toBeUndefined();

      expect(error.mock.calls).toEqual([['Failed to notify on ShareCreated shareId=share-1: boom', boom.stack]]);
    });

    it('catches what is thrown before the first await (#2081)', async () => {
      listener.failure = boom;

      await expect(listener.throwsAtOnce(event)).resolves.toBeUndefined();

      expect(error.mock.calls).toEqual([['Failed before the first await shareId=share-1: boom', boom.stack]]);
    });

    it('logs a thrown value that is not an Error (#2081)', async () => {
      listener.failure = 'string throw';

      await expect(listener.onCreated(event)).resolves.toBeUndefined();

      expect(error.mock.calls).toEqual([['Failed to notify on ShareCreated shareId=share-1: string throw']]);
    });

    it('leaves a method that succeeds alone, and logs nothing (#2081)', async () => {
      await expect(listener.onCreated(event)).resolves.toBeUndefined();

      expect(listener.told).toEqual(['share-1']);
      expect(error).not.toHaveBeenCalled();
    });

    it("keeps a private method's extra and defaulted arguments (#2081)", async () => {
      await listener.onOccurrence(event);

      expect(listener.told).toEqual(['Confirmed share-1 all']);

      listener.failure = boom;
      await listener.onOccurrence(event);

      expect(error.mock.calls).toEqual([['Failed to notify Confirmed shareId=share-1: boom', boom.stack]]);
    });
  });

  it('still registers an @OnEvent handler, which runs and whose failure is logged (#2081)', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const module = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot()],
      providers: [ShareListener],
    }).compile();
    await module.init();
    const listener = module.get(ShareListener);
    const emitter = module.get(EventEmitter2);

    // An `async` listener starts on a later turn, and `emit` doesn't wait for it.
    const emitAndSettle = async () => {
      emitter.emit('share.created', event);
      await setImmediate();
    };

    await emitAndSettle();

    expect(listener.told).toEqual(['share-1']);

    listener.failure = boom;
    await emitAndSettle();

    // One line: Nest logs a rejected handler too, so a second would mean the failure escaped.
    expect(error.mock.calls).toEqual([['Failed to notify on ShareCreated shareId=share-1: boom', boom.stack]]);
    await module.close();
  });

  // The class's name reaches the record only through a real logger: a spy on
  // `Logger.prototype` sees the message and the stack, not the context.
  it("logs under the name of the method's class (#2081)", async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const previous: LoggerService | undefined = Logger['staticInstanceRef'];
    Logger.overrideLogger(new NestjsPinoLogger(new PinoLogger({ pinoHttp: { logger: pino({}, sink) } }), {}));

    try {
      const listener = new ShareListener();
      listener.failure = boom;
      await listener.onCreated(event);
    } finally {
      Logger.overrideLogger(previous ?? false);
    }

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      context: 'ShareListener',
      err: { stack: expect.stringMatching(/\n\s*at /) },
      msg: 'Failed to notify on ShareCreated shareId=share-1: boom',
    });
  });

  // Checked by `logger:typecheck`: an unused `@ts-expect-error` is an error.
  it('refuses at compile time a describe for another event, a method with a result, and one that is not async (#2081)', () => {
    class Refused {
      // @ts-expect-error `describe` reads an event this method doesn't take
      @LogsFailure(({ role }: RoleChanged) => role)
      async otherEvent(_event: ShareCreated): Promise<void> {
        return;
      }

      // @ts-expect-error after a failure the caller would get undefined for a string
      @LogsFailure(({ after }: ShareCreated) => after.id)
      async withResult({ after }: ShareCreated): Promise<string> {
        return after.id;
      }

      // @ts-expect-error a failure in work this starts and doesn't return would escape the log
      @LogsFailure(({ after }: ShareCreated) => after.id)
      notAsync(_event: ShareCreated): void {
        return;
      }
    }

    expect(Refused).toBeDefined();
  });
});
