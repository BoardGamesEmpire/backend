import { EventChatAccess, EventParticipationStatus, Reach, ResourceType, SystemRole } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import type { Response } from 'supertest';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKeyWithArrangedScopes } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { createEventChatClient, freshMarker } from './event-chat-request';
import { arrangeAttendee, hoursFromNow } from './event-fixtures';
import type { AssignableAttendeeRole } from './event-join';
import { createEventInviteClient, inviteAndAccept } from './event-join';
import { attendeesPath, BROWSE_PATH, createEventClient, EVENTS_PATH } from './event-request';
import { eventReplayEnvelope } from './event-wire';

const { Attending, Invited, Maybe, NotAttending } = EventParticipationStatus;

/**
 * The RSVPs each level admits, for reading and for posting alike. Written out
 * by hand rather than read from the api's own table, so a change there fails
 * here until it is made here too (#1544).
 */
const ADMITTED: Readonly<Record<EventChatAccess, readonly EventParticipationStatus[]>> = {
  [EventChatAccess.AllAttendees]: [Attending, Invited, Maybe, NotAttending],
  [EventChatAccess.Responded]: [Attending, Maybe, NotAttending],
  [EventChatAccess.MaybeOrAttending]: [Attending, Maybe],
  [EventChatAccess.Attending]: [Attending],
};

const LEVELS = [
  EventChatAccess.AllAttendees,
  EventChatAccess.Responded,
  EventChatAccess.MaybeOrAttending,
  EventChatAccess.Attending,
] as const;

const RSVPS = [Attending, Invited, Maybe, NotAttending] as const;

/** Every chat permission there is, as the event roles hold them. */
const CHAT_SLUGS = [
  'create:event_chat_message',
  'delete:event_chat_message',
  'delete:event_chat_message:own',
  'read:event_chat_message',
  'update:event_chat_message:own',
] as const;

/** An event chat with one message in it, the host's, whose text is `marker`. */
interface ArrangedChat {
  readonly eventId: string;
  readonly marker: string;
  readonly messageId: string;
}

/**
 * Who an event chat admits, over the real routes (#1545, #1543, #1544).
 *
 * A server role gives no way in, and neither does a household's: an attendee's
 * own row decides, with their RSVP, event role and the event policy read live
 * (ADR 0009). Whatever keeps someone out of the chat is asked of all four
 * routes, since no route carries a guard of its own to fall back on, and sits
 * beside a control showing the same requests succeed for someone the chat
 * admits. A refusal to post is asked of a send and, mostly, an edit.
 *
 * A message's text is a word made for the test, so a refusal that let it
 * through would show in the raw answer, whatever field carried it.
 */
describe('who an event chat admits (#1545)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const chat = createEventChatClient(baseUrl);
  const { createEvent, createdEventId } = createEventClient(baseUrl);
  const { sentInvite } = createEventInviteClient(baseUrl);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const readEvent = (caller: Caller, eventId: string) =>
    request(baseUrl).get(`${EVENTS_PATH}/${eventId}`).set(caller.headers);

  const rsvp = (by: AuthenticatedActor, eventId: string, attendeeId: string, status: EventParticipationStatus) =>
    request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${attendeeId}/status`)
      .set(by.headers)
      .send({ status });

  /** An answer in a word: its status, and its code when it is refused. */
  const outcomeOf = ({ body, status }: Response): string =>
    status < 400 ? `${status}` : `${status} ${body.code ?? 'uncoded'}`;

  const storedMessages = (eventId: string) =>
    db.client.eventChatMessage.findMany({ where: { eventId }, orderBy: { sequence: 'asc' } });

  /** An event of `host`'s, or the one given, with one message of theirs in its chat. */
  const arrangeChat = async (host: AuthenticatedActor, body: Record<string, unknown> = {}): Promise<ArrangedChat> => {
    const eventId = await createdEventId(host, body);
    const marker = freshMarker();
    const { id: messageId } = await chat.sent(host, eventId, marker);

    return { eventId, marker, messageId };
  };

  /** What each chat route answers `caller`: a read, a send, and an edit and a delete of the message named. */
  const answersOf = async (caller: Caller, eventId: string, messageId: string) => ({
    history: await chat.history(caller, eventId),
    send: await chat.send(caller, eventId, 'Sent by someone the chat may refuse'),
    edit: await chat.edit(caller, eventId, messageId, 'Edited by someone the chat may refuse'),
    delete: await chat.delete(caller, eventId, messageId),
  });

  /**
   * Fails unless all four routes refuse `caller` with one code, no answer
   * holds the message's text, and the chat's messages are as they were.
   */
  const expectRefusedEverywhere = async (
    caller: Caller,
    { eventId, marker, messageId }: ArrangedChat,
    refusal: { readonly code: string; readonly status: number },
  ) => {
    const before = await storedMessages(eventId);
    expect(before.map(({ body }) => body)).toContain(marker);

    const answers = await answersOf(caller, eventId, messageId);
    const refused = `${refusal.status} ${refusal.code}`;
    expect({
      history: outcomeOf(answers.history),
      send: outcomeOf(answers.send),
      edit: outcomeOf(answers.edit),
      delete: outcomeOf(answers.delete),
    }).toEqual({ history: refused, send: refused, edit: refused, delete: refused });

    for (const response of Object.values(answers)) {
      expectErrorEnvelope(response, refusal);
      expect(response.text).not.toContain(marker);
    }

    expect(await storedMessages(eventId)).toEqual(before);
  };

  const CHAT_NOT_FOUND = { status: 404, code: 'EVENT_CHAT_NOT_FOUND' } as const;
  const USER_REQUIRED = { status: 403, code: 'EVENT_CHAT_USER_REQUIRED' } as const;
  const CHAT_OFF = { status: 403, code: 'EVENT_CHAT_OFF' } as const;

  /**
   * Fails unless `actor` takes part as an attendee who doesn't moderate: they
   * read the host's message, send, edit and delete their own, and may neither
   * edit nor delete the host's, whatever server role they hold.
   */
  const expectAdmittedAsAttendee = async (actor: AuthenticatedActor, { eventId, marker, messageId }: ArrangedChat) => {
    expect((await chat.history(actor, eventId).expect(200)).text).toContain(marker);

    const own = await chat.sent(actor, eventId, 'Here now');
    expect(own.author?.id).toBe(actor.user.id);
    await chat.edit(actor, eventId, own.id, 'Here now, edited').expect(200);
    await chat.delete(actor, eventId, own.id).expect(200);

    expectErrorEnvelope(await chat.edit(actor, eventId, messageId, 'Not theirs to edit'), {
      status: 403,
      code: 'EVENT_CHAT_NOT_AUTHOR',
    });
    expectErrorEnvelope(await chat.delete(actor, eventId, messageId), {
      status: 403,
      code: 'EVENT_CHAT_DELETE_NOT_ALLOWED',
    });
  };

  describe('users who do not attend (#1553)', () => {
    it.each([
      ['the Owner', () => actors.owner()],
      ['an Admin', () => actors.admin()],
      ['a Moderator', () => actors.moderator()],
    ])('finds no chat for %s, and admits them as any attendee once they attend', async (_who, elevatedUser) => {
      const host = await actors.user();
      const elevated = await elevatedUser();
      const arranged = await arrangeChat(host);

      // Control: their server role reads the event itself.
      await readEvent(elevated, arranged.eventId).expect(200);

      await expectRefusedEverywhere(elevated, arranged, CHAT_NOT_FOUND);

      await inviteAndAccept(baseUrl, host, elevated, arranged.eventId);

      await expectAdmittedAsAttendee(elevated, arranged);
    });

    it("finds no chat of a household's event for its owner and its members, and admits each once they attend", async () => {
      const owner = await actors.user();
      const host = await actors.user();
      const member = await actors.user();
      const { household } = await actors.householdWithMembers({
        owner,
        members: [
          { actor: host, role: SystemRole.HouseholdMember },
          { actor: member, role: SystemRole.HouseholdMember },
        ],
      });
      const arranged = await arrangeChat(host, { householdId: household.id });

      for (const outsider of [owner, member]) {
        // Control: the household reads the event itself.
        await readEvent(outsider, arranged.eventId).expect(200);

        await expectRefusedEverywhere(outsider, arranged, CHAT_NOT_FOUND);

        await inviteAndAccept(baseUrl, host, outsider, arranged.eventId);

        await expectAdmittedAsAttendee(outsider, arranged);
      }
    });

    it('finds no chat for a user with no part in the event, nor for one only invited to it', async () => {
      const host = await actors.user();
      const stranger = await actors.user();
      const arranged = await arrangeChat(host);

      await expectRefusedEverywhere(stranger, arranged, CHAT_NOT_FOUND);

      await sentInvite(host, arranged.eventId, { userId: stranger.user.id });

      await expectRefusedEverywhere(stranger, arranged, CHAT_NOT_FOUND);
    });

    it('finds no chat for an attendee a host removed, their own message included', async () => {
      const host = await actors.user();
      const attendee = await actors.user();
      const eventId = await createdEventId(host);
      const { attendeeId } = await inviteAndAccept(baseUrl, host, attendee, eventId);
      const marker = freshMarker();
      const { id: messageId } = await chat.sent(attendee, eventId, marker);

      // Control: until they are removed, the chat and their message are theirs.
      expect((await chat.history(attendee, eventId).expect(200)).text).toContain(marker);
      await chat.edit(attendee, eventId, messageId, marker).expect(200);

      await chat.removeAttendee(host, eventId, attendeeId).expect(200);

      await expectRefusedEverywhere(attendee, { eventId, marker, messageId }, CHAT_NOT_FOUND);

      // Their message stands for those still there.
      expect((await chat.history(host, eventId).expect(200)).text).toContain(marker);
    });
  });

  describe('callers who are not a user signed in as themself', () => {
    it("refuses an attendee's API key, one holding every chat permission included", async () => {
      const host = await actors.user();
      const attendee = await actors.user();
      const arranged = await arrangeChat(host);
      await inviteAndAccept(baseUrl, host, attendee, arranged.eventId);

      // The route that mints keys offers no chat permission, so they are
      // written to the key directly, past its checks.
      const key = await mintApiKeyWithArrangedScopes(baseUrl, db.client, attendee, [
        { resourceType: ResourceType.Event, slugs: ['read:event:participant'] },
        { resourceType: ResourceType.EventChatMessage, slugs: CHAT_SLUGS },
      ]);

      // Control: the key reads the event.
      await readEvent(key, arranged.eventId).expect(200);

      await expectRefusedEverywhere(key, arranged, USER_REQUIRED);

      // Control: the same attendee, signed in as themself.
      await expectAdmittedAsAttendee(attendee, arranged);
    });

    it('refuses an anonymous user on the event', async () => {
      const host = await actors.user();
      const anonymous = await actors.anonymous();
      const arranged = await arrangeChat(host);

      // No route seats an anonymous user, so their row is written directly.
      // The chat refuses them for who they are.
      await arrangeAttendee(db.client, { eventId: arranged.eventId, userId: anonymous.user.id });

      await expectRefusedEverywhere(anonymous, arranged, USER_REQUIRED);

      // Control: what refuses them is the account, not the row.
      const attendee = await actors.user();
      await inviteAndAccept(baseUrl, host, attendee, arranged.eventId);
      await expectAdmittedAsAttendee(attendee, arranged);
    });

    it('answers 401 to a caller with no credentials', async () => {
      const host = await actors.user();
      const { eventId, marker, messageId } = await arrangeChat(host);
      // A delete leaves its row, so only the rows as they were show that the
      // edit and the delete changed nothing.
      const before = await storedMessages(eventId);
      expect(before.map(({ body }) => body)).toContain(marker);

      const answers = Object.values(await answersOf({ headers: {} }, eventId, messageId));

      expect(answers.map(({ status }) => status)).toEqual([401, 401, 401, 401]);
      expect(answers.map(({ text }) => text).join('')).not.toContain(marker);
      expect(await storedMessages(eventId)).toEqual(before);
    });
  });

  describe("the event policy's access levels (#1544)", () => {
    /** What each RSVP should be answered: `admitted` where the level admits it, `refused` where it doesn't. */
    const expectedBy = (level: EventChatAccess, admitted: string, refused: string) =>
      Object.fromEntries(RSVPS.map((status) => [status, ADMITTED[level].includes(status) ? admitted : refused]));

    /** What `ask` is answered for an attendee under each RSVP in turn, which the host sets. */
    const outcomesByRsvp = async (
      host: AuthenticatedActor,
      eventId: string,
      attendeeId: string,
      ask: (status: EventParticipationStatus) => Promise<Response>,
    ) => {
      const outcomes: Record<string, string> = {};

      for (const status of RSVPS) {
        await rsvp(host, eventId, attendeeId, status).expect(200);
        outcomes[status] = outcomeOf(await ask(status));
      }

      return outcomes;
    };

    /**
     * A message of the attendee's for each RSVP, so each can be edited or
     * deleted under its own. The cast: `fromEntries` types every key as string.
     */
    const ownByRsvp = async (attendee: AuthenticatedActor, eventId: string) =>
      Object.fromEntries(
        await Promise.all(
          RSVPS.map(async (status) => [status, (await chat.sent(attendee, eventId, `Sent before ${status}`)).id]),
        ),
      ) as Record<EventParticipationStatus, string>;

    it.each(LEVELS)('admits to reading at %s the RSVPs that level names, and no other', async (level) => {
      const host = await actors.user();
      const attendee = await actors.user();
      const { eventId, marker } = await arrangeChat(host);
      const { attendeeId } = await inviteAndAccept(baseUrl, host, attendee, eventId);
      const own = await ownByRsvp(attendee, eventId);
      await chat
        .setPolicy(host, eventId, { chatReadAccess: level, chatPostAccess: EventChatAccess.Attending })
        .expect(200);
      const outcomes = (ask: (status: EventParticipationStatus) => Promise<Response>) =>
        outcomesByRsvp(host, eventId, attendeeId, ask);

      const read = await outcomes(async () => {
        const response = await chat.history(attendee, eventId);
        expect(response.text.includes(marker)).toBe(response.status === 200);

        return response;
      });
      expect(read).toEqual(expectedBy(level, '200', '403 EVENT_CHAT_READ_NOT_ALLOWED'));

      // Who may not read may not post either, and is told it as a read is.
      // Only those attending may post.
      const posting = (posted: string) => ({
        ...expectedBy(level, '403 EVENT_CHAT_POST_NOT_ALLOWED', '403 EVENT_CHAT_READ_NOT_ALLOWED'),
        [Attending]: posted,
      });
      expect(await outcomes(async () => chat.send(attendee, eventId, 'Hello'))).toEqual(posting('201'));
      expect(await outcomes(async (status) => chat.edit(attendee, eventId, own[status], 'Changed'))).toEqual(
        posting('200'),
      );

      // A reader deletes their own message, without posting, and a non-reader doesn't.
      expect(await outcomes(async (status) => chat.delete(attendee, eventId, own[status]))).toEqual(
        expectedBy(level, '200', '403 EVENT_CHAT_READ_NOT_ALLOWED'),
      );
      const standing = await db.client.eventChatMessage.findMany({
        where: { id: { in: Object.values(own) }, deletedAt: null },
        select: { id: true },
      });
      expect(standing.map(({ id }) => id).sort()).toEqual(
        RSVPS.filter((status) => !ADMITTED[level].includes(status))
          .map((status) => own[status])
          .sort(),
      );
    });

    it.each(LEVELS)('admits to posting at %s the RSVPs that level names, and no other', async (level) => {
      const host = await actors.user();
      const attendee = await actors.user();
      const { eventId } = await arrangeChat(host);
      const { attendeeId } = await inviteAndAccept(baseUrl, host, attendee, eventId);
      const own = await chat.sent(attendee, eventId, 'Sent while everyone could');
      await chat
        .setPolicy(host, eventId, { chatReadAccess: EventChatAccess.AllAttendees, chatPostAccess: level })
        .expect(200);

      const sent = await outcomesByRsvp(host, eventId, attendeeId, async () => chat.send(attendee, eventId, 'Hello'));
      const edited = await outcomesByRsvp(host, eventId, attendeeId, async () =>
        chat.edit(attendee, eventId, own.id, 'Changed'),
      );
      const read = await outcomesByRsvp(host, eventId, attendeeId, async () => chat.history(attendee, eventId));

      expect(sent).toEqual(expectedBy(level, '201', '403 EVENT_CHAT_POST_NOT_ALLOWED'));
      expect(edited).toEqual(expectedBy(level, '200', '403 EVENT_CHAT_POST_NOT_ALLOWED'));
      // Control: the level is for posting alone.
      expect(read).toEqual(expectedBy(EventChatAccess.AllAttendees, '200', 'never'));
    });

    it('lets a spectator post only while spectators may, and within the post access even then', async () => {
      const host = await actors.user();
      const spectator = await actors.user();
      const participant = await actors.user();
      const { eventId, marker } = await arrangeChat(host);
      const { attendeeId } = await inviteAndAccept(baseUrl, host, spectator, eventId, SystemRole.EventSpectator);
      await inviteAndAccept(baseUrl, host, participant, eventId);

      // The default is that they read, and don't post.
      expect((await chat.history(spectator, eventId).expect(200)).text).toContain(marker);
      expect(outcomeOf(await chat.send(spectator, eventId, 'From the side'))).toBe('403 EVENT_CHAT_POST_NOT_ALLOWED');
      // Control: a participant of the same RSVP posts.
      await chat.send(participant, eventId, 'From the table').expect(201);

      await chat.setPolicy(host, eventId, { chatSpectatorsMayPost: true }).expect(200);
      const own = await chat.sent(spectator, eventId, 'From the side');
      await chat.edit(spectator, eventId, own.id, 'From the side, edited').expect(200);

      await chat.setPolicy(host, eventId, { chatPostAccess: EventChatAccess.Attending }).expect(200);
      await rsvp(host, eventId, attendeeId, Maybe).expect(200);
      expect(outcomeOf(await chat.send(spectator, eventId, 'Maybe'))).toBe('403 EVENT_CHAT_POST_NOT_ALLOWED');
      await rsvp(host, eventId, attendeeId, Attending).expect(200);
      await chat.send(spectator, eventId, 'Attending').expect(201);

      await chat.setPolicy(host, eventId, { chatSpectatorsMayPost: false }).expect(200);
      expect(outcomeOf(await chat.send(spectator, eventId, 'Again'))).toBe('403 EVENT_CHAT_POST_NOT_ALLOWED');
      expect(outcomeOf(await chat.edit(spectator, eventId, own.id, 'Again'))).toBe('403 EVENT_CHAT_POST_NOT_ALLOWED');
      // What they sent is still theirs to take back.
      await chat.delete(spectator, eventId, own.id).expect(200);
    });

    it('hides a chat turned off from all but its host, co-host and event moderator, and shows it again turned on', async () => {
      const host = await actors.user();
      const arranged = await arrangeChat(host);
      const { eventId, marker } = arranged;
      const attendeeAs = async (role: AssignableAttendeeRole): Promise<AuthenticatedActor> => {
        const actor = await actors.user();
        await inviteAndAccept(baseUrl, host, actor, eventId, role);

        return actor;
      };

      const moderating = [host, await attendeeAs(SystemRole.EventCoHost), await attendeeAs(SystemRole.EventModerator)];
      const others = [
        await attendeeAs(SystemRole.EventOrganizer),
        await attendeeAs(SystemRole.EventParticipant),
        await attendeeAs(SystemRole.EventGuest),
        await attendeeAs(SystemRole.EventSpectator),
      ];

      // Control: while it is on, all of them read it.
      for (const attendee of [...moderating, ...others]) {
        expect((await chat.history(attendee, eventId).expect(200)).text).toContain(marker);
      }

      await chat.setPolicy(host, eventId, { chatEnabled: false }).expect(200);

      for (const attendee of others) {
        await expectRefusedEverywhere(attendee, arranged, CHAT_OFF);
      }

      for (const attendee of moderating) {
        expect((await chat.history(attendee, eventId).expect(200)).text).toContain(marker);
        const own = await chat.sent(attendee, eventId, 'While it is off');
        await chat.edit(attendee, eventId, own.id, 'While it is off, edited').expect(200);
        await chat.delete(attendee, eventId, own.id).expect(200);
      }

      await chat.setPolicy(host, eventId, { chatEnabled: true }).expect(200);

      for (const attendee of others) {
        expect((await chat.history(attendee, eventId).expect(200)).text).toContain(marker);
      }
    });
  });

  // An event chat's history is held to the ability too, the one place it is
  // (#1545, ADR 0009). A direct denial with no condition, which no route writes
  // today, refuses the history, and leaves the writes, which the access check
  // alone decides.
  it('refuses the history to an attendee denied the read directly, and takes their messages', async () => {
    const host = await actors.user();
    const admin = await actors.admin();
    const denied = await actors.user();
    const attendee = await actors.user();
    const arranged = await arrangeChat(host);
    const { eventId, marker } = arranged;
    // The row's type is what it denies. The permission is a read with no
    // condition: the chat's own is conditioned on the event, which a direct
    // permission's user-only context can't name, so a denial of it denies
    // nothing (`applyUserPermissions`). It comes before the user's first
    // request, so no ability of theirs is kept from before it.
    const { id: permissionId } = await db.client.permission.findUniqueOrThrow({
      where: { slug: 'read:event' },
      select: { id: true },
    });
    await db.client.userPermission.create({
      data: {
        userId: denied.user.id,
        permissionId,
        resourceType: ResourceType.EventChatMessage,
        resourceId: null,
        inverted: true,
        grantedById: admin.user.id,
      },
    });
    await inviteAndAccept(baseUrl, host, denied, eventId);
    await inviteAndAccept(baseUrl, host, attendee, eventId);

    const refused = await chat.history(denied, eventId);
    expectErrorEnvelope(refused, { status: 403, code: 'EVENT_CHAT_READ_NOT_ALLOWED' });
    expect(refused.text).not.toContain(marker);

    // Control: an attendee like them in every other way reads it.
    expect((await chat.history(attendee, eventId).expect(200)).text).toContain(marker);

    const own = await chat.sent(denied, eventId, 'I can still post');
    await chat.edit(denied, eventId, own.id, 'I can still post, edited').expect(200);
    await chat.delete(denied, eventId, own.id).expect(200);
  });

  // A direct denial pinned to one message, which no route writes today,
  // leaves it off the history page, and out of every reply to it on every
  // route: a reply shows what it answers by its id and place alone (#1545,
  // ADR 0009). A reply to it is refused as one to a message not there.
  it('hides a message denied to an attendee directly from the replies to it, and refuses a reply to it', async () => {
    const host = await actors.user();
    const admin = await actors.admin();
    const denied = await actors.user();
    const attendee = await actors.user();
    const { eventId, marker, messageId: deniedId } = await arrangeChat(host);
    const reply = await chat.sent(host, eventId, { body: 'Replying', replyToId: deniedId });
    // The read with no condition `expect`s above uses, pinned to the one
    // message, before the user's first request.
    const { id: permissionId } = await db.client.permission.findUniqueOrThrow({
      where: { slug: 'read:event' },
      select: { id: true },
    });
    await db.client.userPermission.create({
      data: {
        userId: denied.user.id,
        permissionId,
        resourceType: ResourceType.EventChatMessage,
        resourceId: deniedId,
        inverted: true,
        grantedById: admin.user.id,
      },
    });
    await inviteAndAccept(baseUrl, host, denied, eventId);
    await inviteAndAccept(baseUrl, host, attendee, eventId);
    const hidden = { id: deniedId, sequence: 1, revision: 1, body: null, author: null, deletedAt: null };

    const page = await chat.page(denied, eventId);
    expect(JSON.stringify(page)).not.toContain(marker);
    expect(page.messages.map(({ id, replyTo }) => [id, replyTo])).toEqual([[reply.id, hidden]]);

    // Control: a reply of theirs to a message they read shows its text.
    const ownReply = await chat.sent(denied, eventId, { body: 'Mine, replying', replyToId: reply.id });
    expect(ownReply.replyTo).toMatchObject({ id: reply.id, body: 'Replying' });

    const refused = await chat.send(denied, eventId, { body: 'Replying to what I cannot read', replyToId: deniedId });
    expectErrorEnvelope(refused, { status: 400, code: 'EVENT_CHAT_REPLY_NOT_FOUND' });
    expect(refused.text).not.toContain(marker);

    // Control: an attendee like them in every other way reads it, and the reply's view of it.
    const shown = await chat.page(attendee, eventId);
    expect(shown.messages.find(({ id }) => id === reply.id)?.replyTo).toMatchObject({ id: deniedId, body: marker });
    await chat.sent(attendee, eventId, { body: 'Replying too', replyToId: deniedId });
  });

  // What the chat makes of the row a host mute is written to, set here by hand.
  // The routes that write it have their own spec, `event-chat-mute.spec.ts`
  // (#1552).
  describe('a host mute', () => {
    it.each([
      ['with no end', null],
      ['with an end still ahead', hoursFromNow(24)],
    ])(
      '%s stops an attendee sending and editing, and not reading, or deleting what they wrote',
      async (_end, until) => {
        const host = await actors.user();
        const muted = await actors.user();
        const { eventId, marker } = await arrangeChat(host);
        const { attendeeId } = await inviteAndAccept(baseUrl, host, muted, eventId);
        const own = await chat.sent(muted, eventId, 'Before the mute');
        // Control: until it holds, they post.
        await chat.edit(muted, eventId, own.id, 'Before the mute, edited').expect(200);
        const mute = (hostMutedUntil: string | null) =>
          db.client.eventChatState.update({
            where: { attendeeId },
            data: { hostMutedAt: new Date(), hostMutedUntil },
          });
        await mute(until);

        for (const refused of [
          await chat.send(muted, eventId, 'Muted'),
          await chat.edit(muted, eventId, own.id, 'Muted'),
        ]) {
          expectErrorEnvelope(refused, { status: 403, code: 'EVENT_CHAT_MUTED' });
          expect(refused.body.mutedUntil).toBe(until);
        }

        expect((await chat.history(muted, eventId).expect(200)).text).toContain(marker);
        await chat.delete(muted, eventId, own.id).expect(200);

        // Past its end, it no longer holds.
        await mute(hoursFromNow(-1));
        await chat.send(muted, eventId, 'After the mute').expect(201);
      },
    );
  });

  describe('a cancelled or archived event (#795)', () => {
    /** Fails unless the host reads, and neither sends nor edits, because the chat is read-only. */
    const expectReadOnlyForHost = async (host: AuthenticatedActor, { eventId, marker, messageId }: ArrangedChat) => {
      const before = await storedMessages(eventId);

      expect((await chat.history(host, eventId).expect(200)).text).toContain(marker);
      expectErrorEnvelope(await chat.send(host, eventId, 'Too late'), { status: 403, code: 'EVENT_CHAT_READ_ONLY' });
      expectErrorEnvelope(await chat.edit(host, eventId, messageId, 'Too late'), {
        status: 403,
        code: 'EVENT_CHAT_READ_ONLY',
      });

      expect(await storedMessages(eventId)).toEqual(before);
    };

    it('is read-only, the host included, until it is unarchived and reopened, and its messages can be deleted throughout', async () => {
      const host = await actors.user();
      const participant = await actors.user();
      const arranged = await arrangeChat(host);
      const { eventId, messageId } = arranged;
      await inviteAndAccept(baseUrl, host, participant, eventId);

      /** A message of the participant's and one of the host's, sent while the event stands. */
      const sendPair = async () => ({
        theirs: (await chat.sent(participant, eventId, 'From the participant')).id,
        ours: (await chat.sent(host, eventId, 'From the host')).id,
      });
      const whileCancelled = await sendPair();
      const whileArchived = await sendPair();

      /** The participant takes back their own message, and the host removes another. */
      const deletePair = async (pair: { readonly ours: string; readonly theirs: string }) => {
        await chat.delete(participant, eventId, pair.theirs).expect(200);
        await chat.delete(host, eventId, pair.ours).expect(200);
        await expect(
          db.client.eventChatMessage.count({
            where: { id: { in: [pair.ours, pair.theirs] }, body: null, deletedAt: { not: null } },
          }),
        ).resolves.toBe(2);
      };

      await chat.transition(host, eventId, 'cancel').expect(200);
      await expectReadOnlyForHost(host, arranged);
      expect(outcomeOf(await chat.send(participant, eventId, 'Too late'))).toBe('403 EVENT_CHAT_READ_ONLY');
      await deletePair(whileCancelled);

      await chat.transition(host, eventId, 'archive').expect(200);
      await expectReadOnlyForHost(host, arranged);
      await deletePair(whileArchived);

      // Unarchived, it is cancelled still.
      await chat.transition(host, eventId, 'unarchive').expect(200);
      await expectReadOnlyForHost(host, arranged);

      await chat.transition(host, eventId, 'reopen').expect(200);
      await chat.send(host, eventId, 'Back on').expect(201);
      await chat.send(participant, eventId, 'Back on').expect(201);
      await chat.edit(host, eventId, messageId, 'Back on').expect(200);
    });

    // Archiving alone makes it read-only: this event was never cancelled.
    it('is read-only once archived after it has passed, and takes messages again unarchived', async () => {
      const host = await actors.user();
      const arranged = await arrangeChat(host, {
        occurrences: [{ startDate: hoursFromNow(-30), endDate: hoursFromNow(-26) }],
      });
      const { eventId, messageId } = arranged;

      // Control: an event that has passed still takes messages.
      await chat.send(host, eventId, 'That was good').expect(201);

      await chat.transition(host, eventId, 'archive').expect(200);
      await expectReadOnlyForHost(host, arranged);

      await chat.transition(host, eventId, 'unarchive').expect(200);
      await chat.send(host, eventId, 'Again').expect(201);
      await chat.edit(host, eventId, messageId, 'Again').expect(200);
    });
  });

  // An event read that included the chat relation would hand its rows to
  // anyone who reads the event: a denial nested in an include is dropped
  // (docs/agents/gotchas.md), so the ability wouldn't stop it.
  describe('the reads of an event (#1553)', () => {
    it.each([
      ['the Owner', () => actors.owner()],
      ['an Admin', () => actors.admin()],
      ['a Moderator', () => actors.moderator()],
    ])('serve %s no chat message, attending or not', async (_who, elevatedUser) => {
      const host = await actors.user();
      const elevated = await elevatedUser();
      const event = eventReplayEnvelope(
        await createEvent(host, {
          reach: Reach.Public,
          occurrences: [{ label: 'Saturday', startDate: hoursFromNow(24) }],
        }).expect(201),
        'POST /api/events with one date',
      );
      const [occurrence] = event.occurrences;
      const marker = freshMarker();
      await chat.sent(host, event.id, { body: marker, occurrenceId: occurrence.id });

      // Control: the word is in the chat, and would be in a read that served it.
      expect((await chat.history(host, event.id).expect(200)).text).toContain(marker);

      const read = async (path: string) => (await request(baseUrl).get(path).set(elevated.headers).expect(200)).text;
      const readAll = async () => ({
        view: await read(`${EVENTS_PATH}/${event.id}`),
        list: await read(EVENTS_PATH),
        browse: await read(BROWSE_PATH),
        occurrences: await read(`${EVENTS_PATH}/${event.id}/occurrences`),
        occurrence: await read(`${EVENTS_PATH}/${event.id}/occurrences/${occurrence.id}`),
      });
      const holding = (reads: Record<string, string>, text: string) =>
        Object.keys(reads).filter((name) => reads[name].includes(text));

      const outside = await readAll();
      // Control: each read is of this event. `list` is of the events they
      // attend, and `browse` of those they don't, so each is looked at in
      // the half where it holds the event.
      expect(holding(outside, occurrence.id)).toEqual(['view', 'browse', 'occurrences', 'occurrence']);
      expect(holding(outside, marker)).toEqual([]);
      expect(holding(outside, 'chatMessages')).toEqual([]);

      await inviteAndAccept(baseUrl, host, elevated, event.id);

      const attending = await readAll();
      expect(holding(attending, occurrence.id)).toEqual(['view', 'list', 'occurrences', 'occurrence']);
      expect(holding(attending, marker)).toEqual([]);
      expect(holding(attending, 'chatMessages')).toEqual([]);
    });
  });
});
