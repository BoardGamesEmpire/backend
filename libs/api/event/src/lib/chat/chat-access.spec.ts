import type { Actor } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import {
  EventChatAccess,
  EventParticipationStatus,
  ROLE_PERMISSION_CATALOG,
  ROLE_SCOPE,
  SystemRole,
} from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, schemaColumnDefaults } from '@bge/testing';
import type { ChatPost } from './chat-access';
import { chatAccess, decideChatAccess, DEFAULT_CHAT_POLICY } from './chat-access';
import type { ChatFacts, ChatGrants, ChatPolicy } from './chat-facts';
import { chatGrantsOf } from './chat-facts';

const NOW = new Date('2026-11-26T12:00:00.000Z');

const { AllAttendees, Responded, MaybeOrAttending, Attending: AttendingOnly } = EventChatAccess;
const { Invited, NotAttending, Maybe, Attending } = EventParticipationStatus;

const policy = (overrides: Partial<ChatPolicy> = {}): ChatPolicy => ({
  chatEnabled: true,
  chatReadAccess: AllAttendees,
  chatPostAccess: AllAttendees,
  chatSpectatorsMayPost: false,
  ...overrides,
});

/** What the shipped catalog grants `role` in the chat; nothing for a role it doesn't ship. */
const shippedGrants = (role: string | null): ChatGrants =>
  chatGrantsOf((ROLE_PERMISSION_CATALOG as Readonly<Record<string, readonly string[]>>)[role ?? ''] ?? []);

/**
 * An attending participant of a live event, under the event policy's default
 * chat controls, with no host mute. The role's grants are the shipped
 * catalog's unless the overrides give others.
 */
const facts = (overrides: Partial<ChatFacts> = {}): ChatFacts => {
  const role = overrides.role === undefined ? SystemRole.EventParticipant : overrides.role;

  return {
    attendeeId: 'attendee-1',
    status: Attending,
    role,
    grants: shippedGrants(role),
    cancelledAt: null,
    archivedAt: null,
    policy: policy(),
    hostMutedAt: null,
    hostMutedUntil: null,
    ...overrides,
  };
};

/** Each event chat setting's column default, from the schema. */
const chatColumnDefaults = (): Record<string, unknown> =>
  Object.fromEntries(Object.entries(schemaColumnDefaults('EventPolicy')).filter(([name]) => name.startsWith('chat')));

const ALL_GRANTS: ChatGrants = { read: true, post: true, moderate: true, deleteOwn: true, editOwn: true };

/** Whoever moderates the chat and may post: the access a host reads with, own grants and all. */
const MODERATING_ACCESS = {
  canRead: true,
  attendeeId: 'attendee-1',
  moderates: true,
  mayDeleteOwn: true,
  post: { allowed: true },
  edit: { allowed: true },
} as const;

const MODERATING_ROLES = [SystemRole.EventHost, SystemRole.EventCoHost, SystemRole.EventModerator];

/**
 * Which RSVPs each chat access level admits (#1544), written out for every
 * pair rather than derived, so the table is the specification the decision is
 * held to.
 */
const ADMITTED: readonly [EventChatAccess, EventParticipationStatus, boolean][] = [
  [AllAttendees, Invited, true],
  [AllAttendees, NotAttending, true],
  [AllAttendees, Maybe, true],
  [AllAttendees, Attending, true],
  [Responded, Invited, false],
  [Responded, NotAttending, true],
  [Responded, Maybe, true],
  [Responded, Attending, true],
  [MaybeOrAttending, Invited, false],
  [MaybeOrAttending, NotAttending, false],
  [MaybeOrAttending, Maybe, true],
  [MaybeOrAttending, Attending, true],
  [AttendingOnly, Invited, false],
  [AttendingOnly, NotAttending, false],
  [AttendingOnly, Maybe, false],
  [AttendingOnly, Attending, true],
];

describe('decideChatAccess (#1543, #1544)', () => {
  it('lets an attending participant read and post, moderating nothing', () => {
    expect(decideChatAccess(facts(), NOW)).toEqual({
      canRead: true,
      attendeeId: 'attendee-1',
      moderates: false,
      mayDeleteOwn: true,
      post: { allowed: true },
      edit: { allowed: true },
    });
  });

  describe('read access, by RSVP', () => {
    it.each(ADMITTED)('at %s, an attendee who is %s reads: %s', (level, status, admitted) => {
      const access = decideChatAccess(facts({ status, policy: policy({ chatReadAccess: level }) }), NOW);

      expect(access).toEqual(
        admitted
          ? expect.objectContaining({ canRead: true })
          : { canRead: false, refusal: 'EVENT_CHAT_READ_NOT_ALLOWED' },
      );
    });
  });

  describe('post access, by RSVP', () => {
    it.each(ADMITTED)('at %s, an attendee who is %s posts: %s', (level, status, admitted) => {
      const access = decideChatAccess(facts({ status, policy: policy({ chatPostAccess: level }) }), NOW);

      expect(access).toEqual(
        expect.objectContaining({
          canRead: true,
          post: admitted
            ? { allowed: true }
            : { allowed: false, refusal: 'EVENT_CHAT_POST_NOT_ALLOWED', mutedUntil: null },
        }),
      );
    });
  });

  describe('spectators', () => {
    it('lets a spectator read but not post while the setting is off', () => {
      expect(decideChatAccess(facts({ role: SystemRole.EventSpectator }), NOW)).toEqual(
        expect.objectContaining({
          canRead: true,
          post: { allowed: false, refusal: 'EVENT_CHAT_POST_NOT_ALLOWED', mutedUntil: null },
        }),
      );
    });

    it('lets a spectator post once the setting is on', () => {
      const access = decideChatAccess(
        facts({ role: SystemRole.EventSpectator, policy: policy({ chatSpectatorsMayPost: true }) }),
        NOW,
      );

      expect(access).toEqual(expect.objectContaining({ canRead: true, post: { allowed: true } }));
    });
  });

  describe('hosts, co-hosts and event moderators', () => {
    it.each(MODERATING_ROLES)('lets a %s who is not attending read and post a chat set to Attending', (role) => {
      const access = decideChatAccess(
        facts({
          role,
          status: NotAttending,
          policy: policy({ chatReadAccess: AttendingOnly, chatPostAccess: AttendingOnly }),
        }),
        NOW,
      );

      expect(access).toEqual(MODERATING_ACCESS);
    });

    // Moderating is a grant, not a role name: the shipped catalog gives the
    // delete-any permission to these three event roles and no other.
    it('are the event roles the shipped catalog gives delete:event_chat_message (#1543)', () => {
      const moderating = Object.values(SystemRole).filter(
        (role) => ROLE_SCOPE[role] === 'event' && shippedGrants(role).moderate,
      );

      expect(moderating.sort()).toEqual([...MODERATING_ROLES].sort());
    });

    it.each([SystemRole.EventOrganizer, SystemRole.EventParticipant, SystemRole.EventGuest, SystemRole.EventSpectator])(
      'counts a %s as moderating nothing',
      (role) => {
        expect(decideChatAccess(facts({ role }), NOW)).toEqual(expect.objectContaining({ moderates: false }));
      },
    );
  });

  // The Owner edits what a shipped event role holds (#772), and a custom
  // event role (#1170) holds what it is given: access follows the grants
  // (#1543).
  describe("the event role's grants", () => {
    it('refuses a read to a role that holds no read of the chat', () => {
      expect(decideChatAccess(facts({ grants: { ...ALL_GRANTS, read: false, moderate: false } }), NOW)).toEqual({
        canRead: false,
        refusal: 'EVENT_CHAT_READ_NOT_ALLOWED',
      });
    });

    it('refuses a read to a role that holds no read, even one that moderates', () => {
      expect(
        decideChatAccess(facts({ role: SystemRole.EventHost, grants: { ...ALL_GRANTS, read: false } }), NOW),
      ).toEqual({ canRead: false, refusal: 'EVENT_CHAT_READ_NOT_ALLOWED' });
    });

    it('lets a role that holds the read but not the post read and not post', () => {
      expect(decideChatAccess(facts({ grants: { ...ALL_GRANTS, post: false, moderate: false } }), NOW)).toEqual({
        canRead: true,
        attendeeId: 'attendee-1',
        moderates: false,
        mayDeleteOwn: true,
        post: { allowed: false, refusal: 'EVENT_CHAT_POST_NOT_ALLOWED', mutedUntil: null },
        edit: { allowed: false, refusal: 'EVENT_CHAT_POST_NOT_ALLOWED', mutedUntil: null },
      });
    });

    it('lets a spectator the event lets post still not post, once the post is taken from the role', () => {
      const access = decideChatAccess(
        facts({
          role: SystemRole.EventSpectator,
          grants: { ...ALL_GRANTS, post: false, moderate: false },
          policy: policy({ chatSpectatorsMayPost: true }),
        }),
        NOW,
      );

      expect(access).toEqual(
        expect.objectContaining({
          post: { allowed: false, refusal: 'EVENT_CHAT_POST_NOT_ALLOWED', mutedUntil: null },
        }),
      );
    });

    it('refuses a role the shipped catalog has no chat grant for', () => {
      expect(decideChatAccess(facts({ role: 'ChatCaptain' }), NOW)).toEqual({
        canRead: false,
        refusal: 'EVENT_CHAT_READ_NOT_ALLOWED',
      });
    });

    it('lets a custom role that holds the delete-any permission moderate: posting with the chat off and a host mute on it', () => {
      const access = decideChatAccess(
        facts({
          role: 'ChatCaptain',
          grants: ALL_GRANTS,
          policy: policy({ chatEnabled: false }),
          hostMutedAt: new Date('2026-11-26T10:00:00.000Z'),
          hostMutedUntil: null,
        }),
        NOW,
      );

      expect(access).toEqual(MODERATING_ACCESS);
    });
  });

  describe('chat off', () => {
    it('refuses an attendee', () => {
      expect(decideChatAccess(facts({ policy: policy({ chatEnabled: false }) }), NOW)).toEqual({
        canRead: false,
        refusal: 'EVENT_CHAT_OFF',
      });
    });

    it('refuses a spectator, even one the event lets post', () => {
      const access = decideChatAccess(
        facts({
          role: SystemRole.EventSpectator,
          policy: policy({ chatEnabled: false, chatSpectatorsMayPost: true }),
        }),
        NOW,
      );

      expect(access).toEqual({ canRead: false, refusal: 'EVENT_CHAT_OFF' });
    });

    // Hosts, co-hosts and event moderators always read and post (#1544).
    it.each(MODERATING_ROLES)('lets a %s read and post', (role) => {
      expect(decideChatAccess(facts({ role, policy: policy({ chatEnabled: false }) }), NOW)).toEqual(MODERATING_ACCESS);
    });

    // Only a cancelled or archived event stops them posting (#1544).
    it.each(MODERATING_ROLES)('leaves a %s read-only on a cancelled event', (role) => {
      const access = decideChatAccess(facts({ role, cancelledAt: NOW, policy: policy({ chatEnabled: false }) }), NOW);

      expect(access).toEqual({
        canRead: true,
        attendeeId: 'attendee-1',
        moderates: true,
        mayDeleteOwn: true,
        post: { allowed: false, refusal: 'EVENT_CHAT_READ_ONLY', mutedUntil: null },
        edit: { allowed: false, refusal: 'EVENT_CHAT_READ_ONLY', mutedUntil: null },
      });
    });
  });

  describe('a cancelled or archived event', () => {
    it.each([
      ['cancelled', SystemRole.EventParticipant, { cancelledAt: NOW }],
      ['cancelled', SystemRole.EventHost, { cancelledAt: NOW }],
      ['archived', SystemRole.EventParticipant, { archivedAt: NOW }],
      ['archived', SystemRole.EventHost, { archivedAt: NOW }],
    ])('is read-only for a %s event, to a %s too', (_state, role, closed) => {
      expect(decideChatAccess(facts({ role, ...closed }), NOW)).toEqual(
        expect.objectContaining({
          canRead: true,
          post: { allowed: false, refusal: 'EVENT_CHAT_READ_ONLY', mutedUntil: null },
        }),
      );
    });
  });

  describe('host mutes', () => {
    const MUTED_AT = new Date('2026-11-26T10:00:00.000Z');

    it('stops an attendee posting until it is lifted, when it has no end', () => {
      expect(decideChatAccess(facts({ hostMutedAt: MUTED_AT, hostMutedUntil: null }), NOW)).toEqual(
        expect.objectContaining({
          canRead: true,
          post: { allowed: false, refusal: 'EVENT_CHAT_MUTED', mutedUntil: null },
        }),
      );
    });

    it('stops an attendee posting until its end, and names the end', () => {
      const until = new Date('2026-11-26T13:00:00.000Z');

      expect(decideChatAccess(facts({ hostMutedAt: MUTED_AT, hostMutedUntil: until }), NOW)).toEqual(
        expect.objectContaining({
          canRead: true,
          post: { allowed: false, refusal: 'EVENT_CHAT_MUTED', mutedUntil: until },
        }),
      );
    });

    it('no longer stops an attendee posting once its end has passed', () => {
      const until = new Date('2026-11-26T11:59:59.000Z');

      expect(decideChatAccess(facts({ hostMutedAt: MUTED_AT, hostMutedUntil: until }), NOW)).toEqual(
        expect.objectContaining({ post: { allowed: true } }),
      );
    });

    it('no longer stops an attendee posting at the very moment it ends', () => {
      expect(decideChatAccess(facts({ hostMutedAt: MUTED_AT, hostMutedUntil: new Date(NOW) }), NOW)).toEqual(
        expect.objectContaining({ post: { allowed: true } }),
      );
    });

    it.each(MODERATING_ROLES)('never stops a %s posting', (role) => {
      expect(decideChatAccess(facts({ role, hostMutedAt: MUTED_AT, hostMutedUntil: null }), NOW)).toEqual(
        expect.objectContaining({ moderates: true, post: { allowed: true } }),
      );
    });

    // The host mute is checked last: a reader who couldn't post anyway is
    // told why, with no host mute's end to wait for (#1543).
    it('leaves a host-muted spectator refused as a spectator, while the setting is off', () => {
      const until = new Date('2026-11-26T13:00:00.000Z');
      const access = decideChatAccess(
        facts({ role: SystemRole.EventSpectator, hostMutedAt: MUTED_AT, hostMutedUntil: until }),
        NOW,
      );

      expect(access).toEqual(
        expect.objectContaining({
          canRead: true,
          post: { allowed: false, refusal: 'EVENT_CHAT_POST_NOT_ALLOWED', mutedUntil: null },
        }),
      );
    });

    it('leaves a host-muted attendee of a cancelled event refused as read-only', () => {
      const until = new Date('2026-11-26T13:00:00.000Z');
      const access = decideChatAccess(facts({ cancelledAt: NOW, hostMutedAt: MUTED_AT, hostMutedUntil: until }), NOW);

      expect(access).toEqual(
        expect.objectContaining({
          canRead: true,
          post: { allowed: false, refusal: 'EVENT_CHAT_READ_ONLY', mutedUntil: null },
        }),
      );
    });
  });

  // A reader's own messages are theirs through their own grants, which the
  // event's policy doesn't touch: an edit is a post that needs the edit grant
  // too, and a delete is allowed while the chat is read-only or the author is
  // under a host mute (#1545).
  describe('own messages (#1545)', () => {
    const MUTED_AT = new Date('2026-11-26T10:00:00.000Z');
    const MUTED_UNTIL = new Date('2026-11-26T13:00:00.000Z');
    const REFUSED_EDIT = { allowed: false, refusal: 'EVENT_CHAT_EDIT_NOT_ALLOWED', mutedUntil: null };

    // Grants of a plain participant: every grant but the moderating one, so a
    // reader's post follows the event's policy, a host mute and a closed event.
    const PARTICIPANT_GRANTS: ChatGrants = { ...ALL_GRANTS, moderate: false };

    // The same grants with the moderating one, written out so it is plain
    // which case moderates.
    const MODERATING_GRANTS: ChatGrants = { ...ALL_GRANTS, moderate: true };

    const withoutEdit: ChatGrants = { ...PARTICIPANT_GRANTS, editOwn: false };
    const withoutDelete: ChatGrants = { ...PARTICIPANT_GRANTS, deleteOwn: false };

    /** Each way but a missing post grant that the post is refused, as facts overrides, with the refusal it gives. */
    const POST_REFUSALS: readonly [string, Partial<ChatFacts>, ChatPost][] = [
      ['cancelled', { cancelledAt: NOW }, { allowed: false, refusal: 'EVENT_CHAT_READ_ONLY', mutedUntil: null }],
      ['archived', { archivedAt: NOW }, { allowed: false, refusal: 'EVENT_CHAT_READ_ONLY', mutedUntil: null }],
      [
        'host-muted to a set end',
        { hostMutedAt: MUTED_AT, hostMutedUntil: MUTED_UNTIL },
        { allowed: false, refusal: 'EVENT_CHAT_MUTED', mutedUntil: MUTED_UNTIL },
      ],
      [
        'host-muted with no end',
        { hostMutedAt: MUTED_AT, hostMutedUntil: null },
        { allowed: false, refusal: 'EVENT_CHAT_MUTED', mutedUntil: null },
      ],
      [
        'a spectator',
        { role: SystemRole.EventSpectator },
        { allowed: false, refusal: 'EVENT_CHAT_POST_NOT_ALLOWED', mutedUntil: null },
      ],
      [
        'not admitted by the policy for their RSVP',
        { status: Invited, policy: policy({ chatPostAccess: AttendingOnly }) },
        { allowed: false, refusal: 'EVENT_CHAT_POST_NOT_ALLOWED', mutedUntil: null },
      ],
    ];

    it.each(POST_REFUSALS)(
      'gives an edit the refusal a post has for a reader who is %s',
      (_state, overrides, refused) => {
        const access = decideChatAccess(facts({ grants: PARTICIPANT_GRANTS, ...overrides }), NOW);

        expect(access).toEqual(expect.objectContaining({ canRead: true, post: refused, edit: refused }));
      },
    );

    it('gives an edit the refusal a post has for a reader whose role holds no post grant', () => {
      const refused = { allowed: false, refusal: 'EVENT_CHAT_POST_NOT_ALLOWED', mutedUntil: null };
      const access = decideChatAccess(facts({ grants: { ...PARTICIPANT_GRANTS, post: false } }), NOW);

      expect(access).toEqual(expect.objectContaining({ canRead: true, post: refused, edit: refused }));
    });

    it('lets a reader who holds the edit grant edit wherever they may post', () => {
      expect(decideChatAccess(facts({ grants: PARTICIPANT_GRANTS }), NOW)).toEqual(
        expect.objectContaining({ moderates: false, post: { allowed: true }, edit: { allowed: true } }),
      );
    });

    it('refuses an edit to a participant who holds no edit grant, while they may still post', () => {
      expect(decideChatAccess(facts({ grants: withoutEdit }), NOW)).toEqual(
        expect.objectContaining({ moderates: false, post: { allowed: true }, edit: REFUSED_EDIT }),
      );
    });

    it.each(MODERATING_ROLES)('refuses an edit to a %s who holds no edit grant, though they moderate', (role) => {
      const access = decideChatAccess(facts({ role, grants: { ...MODERATING_GRANTS, editOwn: false } }), NOW);

      expect(access).toEqual(expect.objectContaining({ moderates: true, post: { allowed: true }, edit: REFUSED_EDIT }));
    });

    // The missing edit grant is the first refusal: each row has another
    // refusal to come ahead of it, which the post carries, and the edit's
    // names no host mute's end.
    it.each(POST_REFUSALS)(
      'refuses an edit for the missing grant before the post refusal, for a reader who is %s',
      (_state, overrides, refused) => {
        const access = decideChatAccess(facts({ grants: withoutEdit, ...overrides }), NOW);

        expect(access).toEqual(expect.objectContaining({ canRead: true, post: refused, edit: REFUSED_EDIT }));
      },
    );

    it('refuses an edit for the missing grant before the refusal a post gives for no post grant', () => {
      const access = decideChatAccess(facts({ grants: { ...withoutEdit, post: false } }), NOW);

      expect(access).toEqual(
        expect.objectContaining({
          post: { allowed: false, refusal: 'EVENT_CHAT_POST_NOT_ALLOWED', mutedUntil: null },
          edit: REFUSED_EDIT,
        }),
      );
    });

    it.each([
      ['participant', SystemRole.EventParticipant, PARTICIPANT_GRANTS],
      ['host', SystemRole.EventHost, MODERATING_GRANTS],
    ])(
      'lets a %s delete their own message when they hold the grant, and not when they do not',
      (_name, role, grants) => {
        expect(decideChatAccess(facts({ role, grants }), NOW)).toEqual(expect.objectContaining({ mayDeleteOwn: true }));
        expect(decideChatAccess(facts({ role, grants: { ...grants, deleteOwn: false } }), NOW)).toEqual(
          expect.objectContaining({ mayDeleteOwn: false }),
        );
      },
    );

    // A delete follows its grant alone: no post refusal, the grant to moderate
    // or the lack of an edit grant changes it.
    it.each([
      ['host-muted', { hostMutedAt: MUTED_AT, hostMutedUntil: null }],
      ['cancelled', { cancelledAt: NOW }],
      ['archived', { archivedAt: NOW }],
      ['a spectator', { role: SystemRole.EventSpectator }],
      ['unable to post', { grants: { ...PARTICIPANT_GRANTS, post: false } }],
      ['unable to edit', { grants: withoutEdit }],
    ])('lets a reader who is %s delete their own message', (_state, overrides) => {
      expect(decideChatAccess(facts({ grants: PARTICIPANT_GRANTS, ...overrides }), NOW)).toEqual(
        expect.objectContaining({ mayDeleteOwn: true }),
      );
    });

    describe.each([
      ['participant', SystemRole.EventParticipant, withoutDelete],
      ['host', SystemRole.EventHost, { ...MODERATING_GRANTS, deleteOwn: false }],
    ])('a %s who holds no delete grant', (_name, role, grants) => {
      it.each([
        ['host-muted', { hostMutedAt: MUTED_AT, hostMutedUntil: null }],
        ['cancelled', { cancelledAt: NOW }],
        ['archived', { archivedAt: NOW }],
        ['in an open, unmuted event', {}],
      ])('may not delete their own message, in a state where they are %s', (_state, overrides) => {
        const access = decideChatAccess(facts({ ...overrides, role, grants }), NOW);

        expect(access).toEqual(expect.objectContaining({ moderates: grants.moderate, mayDeleteOwn: false }));
      });
    });
  });

  describe('no attendance', () => {
    // No row: the user isn't an attendee, a host removed them, or the event
    // or its household is deleted (#992). No role row: a removal deleted it
    // (#551).
    it('refuses when there are no facts', () => {
      expect(decideChatAccess(null, NOW)).toEqual({ canRead: false, refusal: 'EVENT_CHAT_NOT_FOUND' });
    });

    it('refuses an attendee with no event role', () => {
      expect(decideChatAccess(facts({ role: null }), NOW)).toEqual({
        canRead: false,
        refusal: 'EVENT_CHAT_NOT_FOUND',
      });
    });
  });

  describe('an event with no policy row', () => {
    // A create is judged by them too, so one that strays from its column would
    // judge levels other than the ones stored (#1544).
    it("takes the defaults of the event policy's columns (#1544)", () => {
      expect(DEFAULT_CHAT_POLICY).toEqual(chatColumnDefaults());
    });

    it('lets an attendee who has not answered read and post, as the defaults do', () => {
      expect(decideChatAccess(facts({ status: Invited, policy: null }), NOW)).toEqual({
        canRead: true,
        attendeeId: 'attendee-1',
        moderates: false,
        mayDeleteOwn: true,
        post: { allowed: true },
        edit: { allowed: true },
      });
    });

    it('refuses a spectator posting, as the defaults do', () => {
      expect(decideChatAccess(facts({ role: SystemRole.EventSpectator, policy: null }), NOW)).toEqual(
        expect.objectContaining({
          canRead: true,
          post: { allowed: false, refusal: 'EVENT_CHAT_POST_NOT_ALLOWED', mutedUntil: null },
        }),
      );
    });
  });
});

describe('chatAccess (#1543)', () => {
  let db: MockDatabaseService;

  const client = () => db as unknown as Prisma.TransactionClient;

  beforeEach(() => {
    db = createMockDatabaseService();
    db.eventAttendee.findFirst.mockResolvedValue(null);
  });

  // An API key, a plugin, the system, a foreign system and an anonymous user
  // are each refused before any read, so the answer says nothing about the
  // event. A plugin acting for a user is refused too: it holds only what was
  // consented to it, never its trigger's attendance. Whether anonymous users
  // join is #488's to decide.
  it.each<[string, Actor]>([
    ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-1' }],
    [
      'a plugin acting for a user',
      { kind: 'plugin', pluginId: 'plugin-1', unit: SERVER_PLUGIN_UNIT, trigger: { kind: 'user', userId: 'user-1' } },
    ],
    ['the system', { kind: 'system', reason: 'test' }],
    ['a foreign system', { kind: 'external', system: 'gateway', identifier: 'gw-1' }],
    ['an anonymous user', { kind: 'anonymous', userId: 'user-1' }],
  ])('refuses %s without reading anything', async (_name, actor) => {
    await expect(chatAccess(client(), actor, 'event-1', NOW)).resolves.toEqual({
      canRead: false,
      refusal: 'EVENT_CHAT_USER_REQUIRED',
    });
    expect(db.eventAttendee.findFirst).not.toHaveBeenCalled();
  });

  it("decides on the signed-in user's own attendance", async () => {
    db.eventAttendee.findFirst.mockResolvedValue({
      id: 'attendee-7',
      status: Attending,
      role: {
        role: {
          name: SystemRole.EventHost,
          permissions: [
            'read:event_chat_message',
            'create:event_chat_message',
            'delete:event_chat_message',
            'delete:event_chat_message:own',
            'update:event_chat_message:own',
          ].map((slug) => ({ permission: { slug } })),
        },
      },
      event: { cancelledAt: null, archivedAt: null, policy: null },
      chatState: null,
    } as never);

    const access = await chatAccess(client(), { kind: 'user', userId: 'user-1' }, 'event-1', NOW);

    expect(db.eventAttendee.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ eventId: 'event-1', userId: 'user-1' }) }),
    );
    expect(access).toEqual({ ...MODERATING_ACCESS, attendeeId: 'attendee-7' });
  });

  it('refuses a signed-in user with no attendance on the event', async () => {
    await expect(chatAccess(client(), { kind: 'user', userId: 'user-1' }, 'event-1', NOW)).resolves.toEqual({
      canRead: false,
      refusal: 'EVENT_CHAT_NOT_FOUND',
    });
  });
});
