import { errorEnvelope } from '@bge/i18n';
import { WsErrorEvents } from '@bge/shared';
import type { Socket } from 'socket.io';
import type { WsFrame } from './ws-error-payload';
import { isRefused, refuseSocket, WsConnectionRefusal, wsErrorPayload, wsExceptionPayload } from './ws-error-payload';

describe('the WebSocket error envelope (#1260)', () => {
  const frame: WsFrame = { pattern: 'search:start', data: { correlationId: 'corr-1' } };

  it('fills the error envelope and the frame it answers', () => {
    expect(wsErrorPayload(404, 'm', frame)).toEqual({
      statusCode: 404,
      error: 'Not Found',
      message: 'm',
      pattern: 'search:start',
      correlationId: 'corr-1',
    });
  });

  it("sends a rendered envelope's fields beside the frame it answers (#1260)", () => {
    expect(wsExceptionPayload(errorEnvelope(409, 'm', { code: 'X' }), frame)).toEqual({
      statusCode: 409,
      error: 'Conflict',
      message: 'm',
      code: 'X',
      pattern: 'search:start',
      correlationId: 'corr-1',
    });
  });

  it("lets no envelope field contradict the frame's pattern and correlationId (#1260)", () => {
    const envelope = errorEnvelope(409, 'm', { pattern: 'other', correlationId: 'other', code: 'X' });

    expect(wsExceptionPayload(envelope, frame)).toEqual({
      statusCode: 409,
      error: 'Conflict',
      message: 'm',
      code: 'X',
      pattern: 'search:start',
      correlationId: 'corr-1',
    });
  });

  it("refuses a connection with a structured exception's code and no frame fields", () => {
    const refusal = new WsConnectionRefusal(503, 'm', { code: 'SESSION_UNAVAILABLE', error: 'Custom' });

    expect(refusal.data).toEqual({
      statusCode: 503,
      error: 'Service Unavailable',
      message: 'm',
      code: 'SESSION_UNAVAILABLE',
    });
  });
});

describe('refuseSocket', () => {
  const socket = () => {
    const rooms = new Set(['socket-1', 'user:u1', 'live:topic']);
    const leave = jest.fn((room: string) => void rooms.delete(room));

    return { id: 'socket-1', rooms, emit: jest.fn(), leave, disconnect: jest.fn() } as unknown as Socket;
  };

  it('tells the client why, then disconnects it', async () => {
    const client = socket();

    await refuseSocket(client, wsErrorPayload(401, 'gone'));

    expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.AuthError, wsErrorPayload(401, 'gone'));
    expect(client.disconnect).toHaveBeenCalledTimes(1);
    expect(isRefused(client)).toBe(true);
  });

  // A second auth:error would have a screen reader announce the same error twice.
  it('sends nothing more when a socket is refused again, during the flush or after it (#1535)', async () => {
    const client = socket();

    const first = refuseSocket(client, wsErrorPayload(401, 'signed out'));
    await refuseSocket(client, wsErrorPayload(401, 'swept'));
    await first;
    await refuseSocket(client, wsErrorPayload(401, 'expired'));

    expect(client.emit).toHaveBeenCalledTimes(1);
    expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.AuthError, wsErrorPayload(401, 'signed out'));
    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });

  // A broadcast sent while auth:error flushes would otherwise reach a socket whose session has ended.
  it('takes the socket out of its rooms as it tells it, all but its own (#1535)', () => {
    const client = socket();

    void refuseSocket(client, wsErrorPayload(401, 'gone'));

    expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.AuthError, wsErrorPayload(401, 'gone'));
    expect([...client.rooms]).toEqual(['socket-1']);
    expect(client.disconnect).not.toHaveBeenCalled();
  });

  // The live sweep awaits every refusal it asked for as the socket's closing.
  it('resolves a second refusal only once the socket is closed (#1535)', async () => {
    const client = socket();

    const first = refuseSocket(client, wsErrorPayload(401, 'signed out'));
    await refuseSocket(client, wsErrorPayload(401, 'swept'));

    expect(client.disconnect).toHaveBeenCalledTimes(1);
    await first;
  });

  it('refuses each socket on its own (#1535)', async () => {
    const [one, other] = [socket(), socket()];

    await Promise.all([refuseSocket(one, wsErrorPayload(401, 'm')), refuseSocket(other, wsErrorPayload(401, 'm'))]);

    expect(one.emit).toHaveBeenCalledTimes(1);
    expect(other.emit).toHaveBeenCalledTimes(1);
  });
});
