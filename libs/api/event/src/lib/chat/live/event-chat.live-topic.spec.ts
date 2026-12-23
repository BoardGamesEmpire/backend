import type { Actor } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import { EventChatAccess, EventParticipationStatus, SystemRole } from '@bge/database';
import type { LiveSubscriber } from '@bge/live';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { Http } from '@status/codes';
import {
  AttendeeRemovedEvent,
  AttendeeRoleChangedEvent,
  AttendeeStatusUpdatedEvent,
} from '../../attendee/events/attendee.events';
import { EventDeletedEvent } from '../../events/event.events';
import {
  EventArchivedEvent,
  EventCancelledEvent,
  EventReopenedEvent,
  EventUnarchivedEvent,
} from '../../lifecycle/events/event-lifecycle.events';
import { EventPolicyUpdatedEvent } from '../../policy/events/event-policy.events';
import type { ChatMessageService } from '../chat-message.service';
import { ChatHostMutedEvent, ChatHostUnmutedEvent } from '../events/chat.events';
import { ChatLiveFrames, eventChatTopic } from './event-chat-live.constants';
import { EventChatLiveTopic } from './event-chat.live-topic';

const SUBSCRIBER_ID = 'subscriber-1';
const MUTED_UNTIL = new Date('2999-01-01T00:00:00.000Z');
const INITIATED = new Date('2026-12-17T12:00:00.000Z');

const READ = { permission: { slug: 'read:event_chat_message' } };
const POST = { permission: { slug: 'create:event_chat_message' } };
const EDIT_OWN = { permission: { slug: 'update:event_chat_message:own' } };

const subscriber = (actor: Actor = { kind: 'user', userId: SUBSCRIBER_ID }): LiveSubscriber => ({
  actor,
  sessionId: 'session-1',
  userId: SUBSCRIBER_ID,
});

/** An attending participant's row, as the facts read selects it, under the event policy's defaults. */
const facts = (overrides: object = {}) => ({
  id: 'attendee-1',
  status: EventParticipationStatus.Attending,
  role: { role: { name: SystemRole.EventParticipant, permissions: [READ, POST, EDIT_OWN] } },
  event: { cancelledAt: null, archivedAt: null, policy: null },
  chatState: null,
  ...overrides,
});

const policy = (overrides: object) => ({
  event: {
    cancelledAt: null,
    archivedAt: null,
    policy: {
      chatEnabled: true,
      chatReadAccess: EventChatAccess.AllAttendees,
      chatPostAccess: EventChatAccess.AllAttendees,
      chatSpectatorsMayPost: false,
      ...overrides,
    },
  },
});

describe('EventChatLiveTopic (#1546)', () => {
  let db: MockDatabaseService;
  let isWholeChatReadable: jest.Mock;
  let topic: EventChatLiveTopic;

  const authorize = (actor?: Actor) => topic.authorize(subscriber(actor), { eventId: 'event-1' });

  const refused = (status: number, code: string) => ({
    allowed: false,
    refusal: expect.objectContaining({ status, response: expect.objectContaining({ code }) }),
  });

  beforeEach(() => {
    db = createMockDatabaseService();
    db.eventAttendee.findFirst.mockResolvedValue(facts() as never);
    isWholeChatReadable = jest.fn().mockResolvedValue(true);
    topic = new EventChatLiveTopic(
      db as unknown as DatabaseService,
      {
        isWholeChatReadable,
      } as unknown as ChatMessageService,
    );
  });

  it('is named for what it follows', () => {
    expect(topic.name).toBe('event-chat');
  });

  describe('parse', () => {
    it("takes the event id from `event:<eventId>:chat`, the live topic a chat's frames go out on", () => {
      expect(topic.parse('event:abc123:chat')).toEqual({ eventId: 'abc123' });
      expect(topic.parse(eventChatTopic('cly-7_x'))).toEqual({ eventId: 'cly-7_x' });
    });

    it.each([
      ['no id', 'event::chat'],
      ['no suffix', 'event:abc123'],
      ['more after the suffix', 'event:abc123:chat:x'],
      ['a space in the id', 'event:a b:chat'],
      ['a separator in the id', 'event:a:b:chat'],
      ['another type', 'import:abc123'],
    ])('returns null, never throws, for %s', (_name, liveTopic) => {
      expect(topic.parse(liveTopic)).toBeNull();
    });
  });

  describe('authorize', () => {
    it("reads access for the subscriber's own actor", async () => {
      await authorize({ kind: 'user', userId: 'somebody-else' });

      expect(db.eventAttendee.findFirst.mock.calls[0][0]?.where).toMatchObject({
        userId: 'somebody-else',
        eventId: 'event-1',
      });
    });

    it('answers an event the subscriber has no chat in as not found, and asks no ability', async () => {
      db.eventAttendee.findFirst.mockResolvedValue(null as never);

      await expect(authorize()).resolves.toEqual({ allowed: false, refusal: 'not-found' });
      expect(isWholeChatReadable).not.toHaveBeenCalled();
    });

    it.each<[string, string, object]>([
      ['the chat is off', 'EVENT_CHAT_OFF', policy({ chatEnabled: false })],
      [
        'their RSVP is below the read level',
        'EVENT_CHAT_READ_NOT_ALLOWED',
        { status: EventParticipationStatus.Maybe, ...policy({ chatReadAccess: EventChatAccess.Attending }) },
      ],
    ])('passes on the refusal when %s, and asks no ability', async (_name, code, overrides) => {
      db.eventAttendee.findFirst.mockResolvedValue(facts(overrides) as never);

      await expect(authorize()).resolves.toEqual(refused(Http.Forbidden, code));
      expect(isWholeChatReadable).not.toHaveBeenCalled();
    });

    it.each<[string, Actor]>([
      ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: SUBSCRIBER_ID }],
      [
        'a plugin acting for a user',
        { kind: 'plugin', pluginId: 'p', unit: SERVER_PLUGIN_UNIT, trigger: { kind: 'user', userId: SUBSCRIBER_ID } },
      ],
    ])('refuses %s as needing a signed-in user, reading nothing', async (_name, actor) => {
      await expect(authorize(actor)).resolves.toEqual(refused(Http.Forbidden, 'EVENT_CHAT_USER_REQUIRED'));
      expect(db.eventAttendee.findFirst).not.toHaveBeenCalled();
      expect(isWholeChatReadable).not.toHaveBeenCalled();
    });

    it('refuses a reader who does not read the whole chat, asking about this event', async () => {
      isWholeChatReadable.mockResolvedValue(false);

      await expect(authorize()).resolves.toEqual(refused(Http.Forbidden, 'EVENT_CHAT_READ_NOT_ALLOWED'));
      expect(isWholeChatReadable).toHaveBeenCalledWith('event-1');
    });

    describe('the state', () => {
      it('says what the subscriber may do, and names no attendee', async () => {
        await expect(authorize()).resolves.toEqual({
          allowed: true,
          state: { edit: { allowed: true }, mayDeleteOwn: false, moderates: false, post: { allowed: true } },
        });
      });

      it.each<[string, Date | null, string | null]>([
        ['with an end', MUTED_UNTIL, MUTED_UNTIL.toISOString()],
        ['with none', null, null],
      ])('carries a host mute %s on the post and the edit', async (_name, hostMutedUntil, mutedUntil) => {
        db.eventAttendee.findFirst.mockResolvedValue(
          facts({ chatState: { hostMutedAt: new Date(0), hostMutedUntil } }) as never,
        );
        const muted = { allowed: false, mutedUntil, refusal: 'EVENT_CHAT_MUTED' };

        await expect(authorize()).resolves.toMatchObject({ state: { edit: muted, post: muted } });
      });

      it('carries the refusal of a read-only chat', async () => {
        db.eventAttendee.findFirst.mockResolvedValue(
          facts({ event: { cancelledAt: new Date(0), archivedAt: null, policy: null } }) as never,
        );

        await expect(authorize()).resolves.toMatchObject({
          state: { post: { allowed: false, mutedUntil: null, refusal: 'EVENT_CHAT_READ_ONLY' } },
        });
      });
    });
  });

  // Typing is relayed, never stored, so what it may say is decided here as the sender, each time (#1549).
  describe('the typing signal (#1549)', () => {
    const type = (actor?: Actor) =>
      topic.signals.decide({ name: 'typing', params: { eventId: 'event-1' }, subscriber: subscriber(actor) });

    const relayed = { outcome: 'relay', frame: ChatLiveFrames.Typing, data: { userId: SUBSCRIBER_ID } };

    beforeEach(() => {
      db.userPreferences.findUnique.mockResolvedValue(null as never);
    });

    it('takes `typing` and no other signal (#1549)', () => {
      expect(topic.signals.names).toEqual(['typing']);
    });

    it("sends `chat:typing` with the sender's id and nothing else (#1549)", async () => {
      await expect(type()).resolves.toEqual(relayed);
      expect(ChatLiveFrames.Typing).toBe('chat:typing');
    });

    it("reads the sender's own setting, and access for their own actor (#1549)", async () => {
      await type();

      expect(db.userPreferences.findUnique).toHaveBeenCalledWith({
        where: { userId: SUBSCRIBER_ID },
        select: { shareTyping: true },
      });
      expect(db.eventAttendee.findFirst.mock.calls[0][0]?.where).toMatchObject({
        userId: SUBSCRIBER_ID,
        eventId: 'event-1',
      });
    });

    it('relays for a sender who shares typing (#1549)', async () => {
      db.userPreferences.findUnique.mockResolvedValue({ shareTyping: true } as never);

      await expect(type()).resolves.toEqual(relayed);
    });

    // Nothing of the chat is asked, so a sender who turned it off costs one read.
    it('drops the signal of a sender who turned sharing off, asking nothing of the chat (#1549)', async () => {
      db.userPreferences.findUnique.mockResolvedValue({ shareTyping: false } as never);

      await expect(type()).resolves.toEqual({ outcome: 'drop' });
      expect(db.eventAttendee.findFirst).not.toHaveBeenCalled();
    });

    it('refuses an event the sender has no chat in as not found (#1549)', async () => {
      db.eventAttendee.findFirst.mockResolvedValue(null as never);

      await expect(type()).resolves.toEqual({ outcome: 'refuse', refusal: 'not-found' });
    });

    it.each<[string, string, object, object?]>([
      ['the chat is off', 'EVENT_CHAT_OFF', policy({ chatEnabled: false })],
      [
        'their RSVP is below the read level',
        'EVENT_CHAT_READ_NOT_ALLOWED',
        { status: EventParticipationStatus.Maybe, ...policy({ chatReadAccess: EventChatAccess.Attending }) },
      ],
      [
        'their RSVP is below the post level',
        'EVENT_CHAT_POST_NOT_ALLOWED',
        { status: EventParticipationStatus.Maybe, ...policy({ chatPostAccess: EventChatAccess.Attending }) },
      ],
      [
        'the chat is read-only',
        'EVENT_CHAT_READ_ONLY',
        { event: { cancelledAt: new Date(0), archivedAt: null, policy: null } },
      ],
      [
        'they are under a host mute',
        'EVENT_CHAT_MUTED',
        { chatState: { hostMutedAt: new Date(0), hostMutedUntil: MUTED_UNTIL } },
        { mutedUntil: MUTED_UNTIL.toISOString() },
      ],
    ])('refuses when %s as a send would be, with %s (#1549)', async (_name, code, overrides, fields = {}) => {
      db.eventAttendee.findFirst.mockResolvedValue(facts(overrides) as never);

      await expect(type()).resolves.toEqual({
        outcome: 'refuse',
        refusal: expect.objectContaining({
          status: Http.Forbidden,
          response: expect.objectContaining({ code, ...fields }),
        }),
      });
    });

    it('refuses an API key as needing a signed-in user (#1549)', async () => {
      await expect(type({ kind: 'apiKey', apiKeyId: 'key-1', userId: SUBSCRIBER_ID })).resolves.toMatchObject({
        outcome: 'refuse',
        refusal: expect.objectContaining({ response: expect.objectContaining({ code: 'EVENT_CHAT_USER_REQUIRED' }) }),
      });
    });

    // No domain event announces a host mute's end, so a signal must judge it by the clock, not wait for a re-check.
    it('relays once a host mute has ended by the clock (#1549)', async () => {
      db.eventAttendee.findFirst.mockResolvedValue(
        facts({ chatState: { hostMutedAt: new Date(0), hostMutedUntil: new Date(1) } }) as never,
      );

      await expect(type()).resolves.toEqual(relayed);
    });
  });

  describe('affectedBy', () => {
    const chat = eventChatTopic('event-1');

    const targetsOf = (event: { readonly constructor: object }, name: string) => {
      const entry = topic.affectedBy.find((affected) => affected.event === name);

      expect(entry).toBeDefined();

      return entry?.targets(event);
    };

    const attendee = (
      userId: string | null,
      status: EventParticipationStatus = EventParticipationStatus.Attending,
    ) => ({
      id: 'attendee-1',
      eventId: 'event-1',
      userId,
      status,
    });

    const removed = (userId: string | null) => {
      const snapshot = { ...attendee(userId), guestName: userId ? null : 'Guest' };

      return new AttendeeRemovedEvent(
        { ...snapshot, removedAt: null },
        { ...snapshot, removedAt: INITIATED },
        'host-1',
        INITIATED,
      );
    };

    const rsvp = (userId: string | null, from: EventParticipationStatus, to: EventParticipationStatus) =>
      new AttendeeStatusUpdatedEvent(attendee(userId, from), attendee(userId, to), userId, INITIATED);

    const cancelSnapshot = {
      id: 'event-1',
      title: 't',
      householdId: null,
      cancelledAt: null,
      cancelledById: null,
      cancelReason: null,
    };
    const archiveSnapshot = { id: 'event-1', householdId: null, archivedAt: null };

    it('listens for exactly the events that may change who reads, or what they may do', () => {
      expect(topic.affectedBy.map(({ event }) => event).sort()).toEqual(
        [
          ChatHostMutedEvent.eventName,
          ChatHostUnmutedEvent.eventName,
          AttendeeRemovedEvent.eventName,
          AttendeeRoleChangedEvent.eventName,
          AttendeeStatusUpdatedEvent.eventName,
          EventPolicyUpdatedEvent.eventName,
          EventCancelledEvent.eventName,
          EventReopenedEvent.eventName,
          EventArchivedEvent.eventName,
          EventUnarchivedEvent.eventName,
          EventDeletedEvent.eventName,
        ].sort(),
      );
    });

    it('re-checks the one user removed, and nobody for a guest', () => {
      expect(targetsOf(removed('user-9'), AttendeeRemovedEvent.eventName)).toEqual([{ topic: chat, userId: 'user-9' }]);
      expect(targetsOf(removed(null), AttendeeRemovedEvent.eventName)).toEqual([]);
    });

    // Reading, posting and moderating all follow the event role (#1547).
    it('re-checks the one user whose event role changed, and nobody for an attendee with no account', () => {
      const changed = (userId: string | null) => {
        const ids = { id: 'attendee-1', eventId: 'event-1', userId };

        return new AttendeeRoleChangedEvent(
          { ...ids, role: SystemRole.EventParticipant },
          { ...ids, role: SystemRole.EventSpectator },
          'host-1',
          INITIATED,
        );
      };

      expect(targetsOf(changed('user-9'), AttendeeRoleChangedEvent.eventName)).toEqual([
        { topic: chat, userId: 'user-9' },
      ]);
      expect(targetsOf(changed(null), AttendeeRoleChangedEvent.eventName)).toEqual([]);
    });

    it('re-checks the one user whose RSVP changed', () => {
      const event = rsvp('user-9', EventParticipationStatus.Attending, EventParticipationStatus.Maybe);

      expect(targetsOf(event, AttendeeStatusUpdatedEvent.eventName)).toEqual([{ topic: chat, userId: 'user-9' }]);
    });

    // A change to the notes alone emits the event too (#903).
    it('re-checks nobody when the RSVP did not change, or the attendee is a guest', () => {
      const unchanged = rsvp('user-9', EventParticipationStatus.Maybe, EventParticipationStatus.Maybe);
      const guest = rsvp(null, EventParticipationStatus.Attending, EventParticipationStatus.Maybe);

      expect(targetsOf(unchanged, AttendeeStatusUpdatedEvent.eventName)).toEqual([]);
      expect(targetsOf(guest, AttendeeStatusUpdatedEvent.eventName)).toEqual([]);
    });

    // A host mute, or its lifting, changes what one subscriber may do and
    // nobody else's, so the live sweep's 5 minutes would leave them posting
    // against REST's refusal, or refused after it is lifted (#1552).
    describe.each([
      ['a host mute', ChatHostMutedEvent, 'event.chat.host_muted'],
      ['the lifting of one', ChatHostUnmutedEvent, 'event.chat.host_unmuted'],
    ] as const)('for %s', (_what, Event, name) => {
      const ids = { id: 'attendee-1', eventId: 'event-1', userId: 'user-9' };
      const held = { ...ids, hostMutedAt: INITIATED, hostMutedUntil: null };
      const none = { ...ids, hostMutedAt: null, hostMutedUntil: null };
      const build = (userId = 'user-9') =>
        Event === ChatHostMutedEvent
          ? new ChatHostMutedEvent({ ...none, userId }, { ...held, userId }, INITIATED)
          : new ChatHostUnmutedEvent({ ...held, userId }, { ...none, userId }, INITIATED);

      it('is the name of the domain event', () => {
        expect(Event.eventName).toBe(name);
      });

      it("re-checks the one user it is on, from the event's after, on the event's chat", () => {
        expect(targetsOf(build(), name)).toEqual([{ topic: chat, userId: 'user-9' }]);
        expect(targetsOf(build('user-4'), name)).toEqual([{ topic: chat, userId: 'user-4' }]);
      });

      it("reads the event and the user from the event's after, not its before", () => {
        const event = new Event(
          { ...ids, eventId: 'event-0', userId: 'user-0', hostMutedAt: null, hostMutedUntil: null },
          { ...ids, eventId: 'event-1', userId: 'user-9', hostMutedAt: INITIATED, hostMutedUntil: null },
          INITIATED,
        );

        expect(targetsOf(event, name)).toEqual([{ topic: chat, userId: 'user-9' }]);
      });
    });

    const policyChanged = (changed: object) =>
      new EventPolicyUpdatedEvent({ id: 'policy-1' }, { id: 'policy-1', ...changed }, 'event-1', INITIATED);

    it.each([['chatEnabled'], ['chatReadAccess'], ['chatPostAccess'], ['chatSpectatorsMayPost']])(
      "re-checks everyone on the event's chat when the policy's %s changed",
      (field) => {
        expect(targetsOf(policyChanged({ [field]: true }), EventPolicyUpdatedEvent.eventName)).toEqual([
          { topic: chat },
        ]);
      },
    );

    it('re-checks nobody for a policy change that leaves the chat alone', () => {
      expect(targetsOf(policyChanged({ maxAttendees: 4 }), EventPolicyUpdatedEvent.eventName)).toEqual([]);
    });

    it.each<[string, () => { readonly constructor: object }]>([
      [EventCancelledEvent.eventName, () => new EventCancelledEvent(cancelSnapshot, cancelSnapshot, 'h', INITIATED)],
      [EventReopenedEvent.eventName, () => new EventReopenedEvent(cancelSnapshot, cancelSnapshot, 'h', INITIATED)],
      [EventArchivedEvent.eventName, () => new EventArchivedEvent(archiveSnapshot, archiveSnapshot, INITIATED)],
      [EventUnarchivedEvent.eventName, () => new EventUnarchivedEvent(archiveSnapshot, archiveSnapshot, INITIATED)],
      [
        EventDeletedEvent.eventName,
        () => new EventDeletedEvent({ id: 'event-1', title: 't', createdById: 'h', householdId: null }, 'h', INITIATED),
      ],
    ])("re-checks everyone on the event's chat for %s", (name, build) => {
      expect(targetsOf(build(), name)).toEqual([{ topic: chat }]);
    });

    it('answers no targets, and never throws, for a payload that is not the event', () => {
      for (const { targets } of topic.affectedBy) {
        expect(targets({})).toEqual([]);
        expect(targets(null)).toEqual([]);
      }
    });
  });
});
