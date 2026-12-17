import type { SessionEnding } from '@bge/auth';
import { SessionEndedEvent } from '@bge/auth';
import { Logger } from '@nestjs/common';
import { endSessionOnEveryNamespace } from '../base/authenticated.gateway';
import { SessionEndRelay } from './session-end.relay';

jest.mock('../base/authenticated.gateway', () => ({ endSessionOnEveryNamespace: jest.fn() }));

describe('SessionEndRelay', () => {
  let debug: jest.SpyInstance;

  beforeEach(() => {
    debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.mocked(endSessionOnEveryNamespace).mockClear();
  });

  it.each<[string, SessionEnding]>([
    ['a session end', { kind: 'session', sessionId: 'session-1', userId: 'user-1' }],
    ['a user-wide end', { kind: 'user', revokedBefore: 1000, userId: 'user-1' }],
  ])('ends the sockets of %s on every namespace (#1535)', (_, ending) => {
    new SessionEndRelay().handle(new SessionEndedEvent(ending));

    expect(endSessionOnEveryNamespace).toHaveBeenCalledWith(ending);
  });

  it.each<[string, SessionEnding, string]>([
    [
      'a session end',
      { kind: 'session', sessionId: 'session-1', userId: 'user-1' },
      'Ending the sockets of an ended session: kind=session userId=user-1 sessionId=session-1',
    ],
    [
      'a user-wide end',
      { kind: 'user', revokedBefore: 1000, userId: 'user-1' },
      'Ending the sockets of an ended session: kind=user userId=user-1 revokedBefore=1000',
    ],
  ])('logs %s by its ids, never a token (#1535)', (_, ending, line) => {
    new SessionEndRelay().handle(new SessionEndedEvent(ending));

    expect(debug).toHaveBeenCalledWith(line);
  });
});
