import { liveTopicRoom, sessionRoom, topicOfRoom, userRoom } from './live-rooms';

describe('the rooms of the live namespace (#1533)', () => {
  it('names the room of a live topic after the whole live topic string (#1533)', () => {
    expect(liveTopicRoom('event:abc:chat')).toBe('topic:event:abc:chat');
  });

  it('names the room of a user and of a session (#1533)', () => {
    expect(userRoom('u1')).toBe('user:u1');
    expect(sessionRoom('s1')).toBe('session:s1');
  });

  it('reads a live topic back from the room named after it (#1538)', () => {
    expect(topicOfRoom(liveTopicRoom('import:abc'))).toBe('import:abc');
  });

  it('reads no live topic from a room that is not a live topic room, or from one with no live topic (#1538)', () => {
    expect(topicOfRoom('user:u1')).toBeNull();
    expect(topicOfRoom('session:s1')).toBeNull();
    expect(topicOfRoom('topic:')).toBeNull();
  });
});
