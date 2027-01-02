import type { Logger } from '@nestjs/common';
import { disposePlugin } from './dispose-plugin';

describe('disposePlugin', () => {
  const logger = (): jest.Mocked<Pick<Logger, 'warn'>> => ({ warn: jest.fn() });
  const inline = <T>(_reason: string, work: () => T): T => work();

  afterEach(() => {
    jest.useRealTimers();
  });

  it('logs and resolves when the hook throws (#1686)', async () => {
    const log = logger();

    await expect(
      disposePlugin({
        slug: 'acme.demo-sink',
        product: {
          dispose: () => {
            throw new Error('close failed');
          },
        },
        asPlugin: inline,
        logger: log as unknown as Logger,
      }),
    ).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("'acme.demo-sink'"));
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('close failed'));
  });

  it('logs and resolves when the hook rejects', async () => {
    const log = logger();

    await disposePlugin({
      slug: 'acme.demo-sink',
      product: { dispose: () => Promise.reject(new Error('async close failed')) },
      asPlugin: inline,
      logger: log as unknown as Logger,
    });

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('async close failed'));
  });

  it('resolves after the bound when the hook never settles (#1686)', async () => {
    jest.useFakeTimers();
    const log = logger();
    let settled = false;

    const done = disposePlugin({
      slug: 'acme.demo-sink',
      product: { dispose: () => new Promise<void>(() => undefined) },
      asPlugin: inline,
      logger: log as unknown as Logger,
    }).then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    await done;

    expect(settled).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('10000'));
  });

  it('runs the hook in the plugin’s actor scope', async () => {
    const entered: string[] = [];
    const asPlugin = <T>(reason: string, work: () => T): T => {
      entered.push(`enter:${reason}`);
      try {
        return work();
      } finally {
        entered.push('leave');
      }
    };

    let insideScope = false;

    await disposePlugin({
      slug: 'acme.demo-sink',
      product: {
        dispose: () => {
          insideScope = entered.at(-1) === 'enter:plugin-dispose';
        },
      },
      asPlugin,
      logger: logger() as unknown as Logger,
    });

    expect(insideScope).toBe(true);
  });

  it('resolves and logs when reading dispose throws (#1686)', async () => {
    const log = logger();
    const product = {
      get dispose(): never {
        throw new Error('getter exploded');
      },
    };

    await expect(
      disposePlugin({ slug: 'acme.demo-sink', product, asPlugin: inline, logger: log as unknown as Logger }),
    ).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('getter exploded'));
  });

  it('reads dispose in the plugin\u2019s actor scope', async () => {
    let readInScope = false;
    let inScope = false;
    const asPlugin = <T>(reason: string, work: () => T): T => {
      inScope = reason === 'plugin-dispose';

      try {
        return work();
      } finally {
        inScope = false;
      }
    };

    const product = {
      get dispose(): undefined {
        readInScope = inScope;

        return undefined;
      },
    };

    await disposePlugin({ slug: 'acme.demo-sink', product, asPlugin, logger: logger() as unknown as Logger });

    expect(readInScope).toBe(true);
  });

  // Reading what the hook threw can run the plugin's code, so the warning is
  // rendered in the plugin's actor scope, not the scope of whatever caused
  // the drop (#1686).
  it('renders what the hook threw in the plugin\u2019s actor scope', async () => {
    const log = logger();
    let inScope = false;
    const readInScope: boolean[] = [];
    const asPlugin = <T>(reason: string, work: () => T): T => {
      inScope = reason === 'plugin-dispose';

      try {
        return work();
      } finally {
        inScope = false;
      }
    };

    const thrown = new Error();
    Object.defineProperty(thrown, 'message', {
      get: () => {
        readInScope.push(inScope);

        return 'close failed';
      },
    });

    await disposePlugin({
      slug: 'acme.demo-sink',
      product: {
        dispose: () => {
          throw thrown;
        },
      },
      asPlugin,
      logger: log as unknown as Logger,
    });

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('close failed'));
    expect(readInScope.length).toBeGreaterThan(0);
    expect(readInScope.every(Boolean)).toBe(true);
  });

  it('logs nothing for a product with no hook', async () => {
    const log = logger();

    await disposePlugin({ slug: 'acme.demo-sink', product: {}, asPlugin: inline, logger: log as unknown as Logger });

    expect(log.warn).not.toHaveBeenCalled();
  });
});
