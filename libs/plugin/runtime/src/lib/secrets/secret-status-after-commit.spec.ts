import { Logger } from '@nestjs/common';
import { secretStatusAfterCommit } from './secret-status-after-commit';

describe('secretStatusAfterCommit (#581)', () => {
  const logger = new Logger('spec');

  afterEach(() => jest.restoreAllMocks());

  it('answers the status the read answers', async () => {
    const status = [{ name: 'apiKey', set: false, updatedAt: null }];

    await expect(secretStatusAfterCommit(logger, 'acme.demo-sink', () => Promise.resolve(status))).resolves.toBe(
      status,
    );
  });

  it('answers null and logs the slug when the read fails, since the write it describes has already committed (#581)', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

    await expect(
      secretStatusAfterCommit(logger, 'acme.demo-sink', () => Promise.reject(new Error('connection lost'))),
    ).resolves.toBeNull();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("'acme.demo-sink'"), expect.any(String));
    expect(error.mock.calls[0][0]).toContain('connection lost');
  });

  it('logs a read that rejects with something other than an Error, without a stack (#581)', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

    await expect(
      secretStatusAfterCommit(logger, 'acme.demo-sink', () => Promise.reject('connection lost')),
    ).resolves.toBeNull();

    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain('connection lost');
    expect(error.mock.calls[0][1]).toBeUndefined();
  });

  it('answers null for a read that throws before it returns a promise', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);

    await expect(
      secretStatusAfterCommit(logger, 'acme.demo-sink', () => {
        throw new Error('stored manifest failed re-validation');
      }),
    ).resolves.toBeNull();
  });
});
