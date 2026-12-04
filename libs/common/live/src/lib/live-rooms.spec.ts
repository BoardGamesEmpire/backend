import { liveTopicRoom, sessionRoom, userRoom } from './live-rooms';

describe('the rooms of the live namespace (#1533)', () => {
  it('names the room of a live topic after the whole live topic string (#1533)', () => {
    expect(liveTopicRoom('event:abc:chat')).toBe('topic:event:abc:chat');
  });

  it('names the room of a user and of a session (#1533)', () => {
    expect(userRoom('u1')).toBe('user:u1');
    expect(sessionRoom('s1')).toBe('session:s1');
  });
});
