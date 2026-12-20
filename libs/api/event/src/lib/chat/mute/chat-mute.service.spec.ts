import type { Actor } from '@bge/actor-context';
import { Auditable } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import { EventParticipationStatus, SystemRole } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, createTestingModuleWithDb, rawQueryText } from '@bge/testing';
import { Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import { ChatHostMutedEvent, ChatHostUnmutedEvent } from '../events/chat.events';
import { ChatMuteService } from './chat-mute.service';

const NOW = new Date('2026-12-17T12:00:00.000Z');
const SOON = new Date('2026-12-17T13:00:00.000Z');
const LATER = new Date('2026-12-18T13:00:00.000Z');
const EARLIER = new Date('2026-12-17T10:00:00.000Z');
const ENDED = new Date('2026-12-17T11:00:00.000Z');

const HOST: Actor = { kind: 'user', userId: 'host-1' };

const READ = { permission: { slug: 'read:event_chat_message' } };
const POST = { permission: { slug: 'create:event_chat_message' } };
const MODERATE = { permission: { slug: 'delete:event_chat_message' } };

/** An attendee row, as the facts read selects it, for someone who doesn't moderate. */
const participant = (overrides: object = {}) => ({
  id: 'target-1',
  status: EventParticipationStatus.Attending,
  role: { role: { name: SystemRole.EventParticipant, permissions: [READ, POST] } },
  event: { cancelledAt: null, archivedAt: null, policy: null },
  chatState: null,
  ...overrides,
});

/** The same for a host, co-host or event moderator, whose role holds the delete-any grant. */
const moderating = (overrides: object = {}) =>
  participant({
    id: 'host-attendee-1',
    role: { role: { name: SystemRole.EventHost, permissions: [READ, POST, MODERATE] } },
    ...overrides,
  });

const USER = { id: 'user-2', username: 'una', profile: { displayName: 'Una', avatarUrl: null } };

/** What the target's read answers: the facts, the user's id and the user as the chat names them. */
const target = (overrides: object = {}) => participant({ userId: 'user-2', user: USER, ...overrides });

const mutedFrom = (hostMutedAt: Date, hostMutedUntil: Date | null) => ({ chatState: { hostMutedAt, hostMutedUntil } });

describe('ChatMuteService (#1552)', () => {
  let service: ChatMuteService;

  /** The service's own client: what runs on it runs outside any transaction and holds no lock. */
  let db: MockDatabaseService;

  /** The client the write's transaction is handed. */
  let tx: MockDatabaseService;

  /** Every step in the order it ran: the mocks count their calls apart. */
  let order: string[];

  /** What the caller's own access read answers, outside the transaction and under its locks. */
  let callerRow: object | null;

  /** What the target's read answers outside the transaction, and what it answers under the lock. */
  let targetRow: object | null;
  let targetRowUnderLock: object | null;

  /** Whether the target's attendee row is there to lock. */
  let targetLockable: boolean;

  let emitter: { emit: jest.Mock; emitAsync: jest.Mock };

  /** Everything a request was refused with. */
  let thrown: unknown[];

  const mute = (until?: Date | null, actor: Actor | null = HOST) => {
    const muting = service.mute(actor, 'event-1', 'target-1', {
      until: until instanceof Date ? until.toISOString() : until,
    });

    muting.catch((error: unknown) => thrown.push(error));

    return muting;
  };

  const unmute = (actor: Actor | null = HOST) => {
    const unmuting = service.unmute(actor, 'event-1', 'target-1');

    unmuting.catch((error: unknown) => thrown.push(error));

    return unmuting;
  };

  const list = (actor: Actor | null = HOST) => service.list(actor, 'event-1');

  const refusal = (status: number, code: string) => ({ status, response: { statusCode: status, code } });

  /** Nothing was locked, written or announced, and no transaction was opened. */
  const nothingTouched = () => {
    expect(order).not.toContain('transaction opens');
    expect(order.filter((step) => step.startsWith('tx:'))).toEqual([]);

    for (const client of [db, tx]) {
      expect(client.$queryRaw).not.toHaveBeenCalled();
      expect(client.eventChatState.upsert).not.toHaveBeenCalled();
      expect(client.eventChatState.update).not.toHaveBeenCalled();
      expect(client.eventChatState.updateMany).not.toHaveBeenCalled();
    }

    expect(emitter.emit).not.toHaveBeenCalled();
  };

  /** What the write left unwritten and unannounced, once it has locked what it judged from. */
  const nothingWritten = () => {
    for (const client of [db, tx]) {
      expect(client.eventChatState.upsert).not.toHaveBeenCalled();
      expect(client.eventChatState.update).not.toHaveBeenCalled();
      expect(client.eventChatState.updateMany).not.toHaveBeenCalled();
    }

    expect(emitter.emit).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    order = [];
    thrown = [];
    callerRow = moderating();
    targetRow = target();
    targetRowUnderLock = target();
    targetLockable = true;
    emitter = {
      emit: jest.fn().mockImplementation(() => {
        order.push('emit');

        return true;
      }),
      emitAsync: jest.fn(),
    };

    for (const level of ['debug', 'error', 'fatal', 'log', 'verbose', 'warn'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }

    const { module, db: moduleDb } = await createTestingModuleWithDb({
      providers: [ChatMuteService, { provide: EventEmitter2, useValue: emitter }],
    });

    service = module.get(ChatMuteService);
    db = moduleDb;
    tx = createMockDatabaseService();

    db.$transaction.mockImplementation((async (run: (client: MockDatabaseService) => Promise<unknown>) => {
      order.push('transaction opens');

      try {
        return await run(tx);
      } finally {
        order.push('transaction ends');
      }
    }) as never);

    /**
     * Two reads share the facts mock: the caller's, by their user, and the
     * target's, by the attendee's id. Each client answers its own.
     */
    const reads = (who: 'db' | 'tx') =>
      (async ({ where }: { where: { id?: string } }) => {
        if (where.id === undefined) {
          order.push(`${who}: caller access`);

          return callerRow;
        }

        order.push(`${who}: target`);

        return who === 'db' ? targetRow : targetRowUnderLock;
      }) as never;

    db.eventAttendee.findFirst.mockImplementation(reads('db'));
    tx.eventAttendee.findFirst.mockImplementation(reads('tx'));

    tx.$queryRaw.mockImplementation((async (query: unknown) => {
      const statement = rawQueryText(query);

      if (/FROM users .* FOR KEY SHARE$/.test(statement)) {
        order.push('tx: lock caller user');

        return [];
      }

      if (/FROM events .* FOR SHARE$/.test(statement)) {
        order.push('tx: lock event');

        return [];
      }

      if (/FROM event_attendees WHERE event_id = \? AND user_id = \? FOR SHARE$/.test(statement)) {
        order.push('tx: lock caller attendee');

        return [{ id: 'host-attendee-1' }];
      }

      if (/FROM event_attendees WHERE id = \? AND event_id = \? FOR NO KEY UPDATE$/.test(statement)) {
        order.push('tx: lock target attendee');

        return targetLockable ? [{ id: 'target-1' }] : [];
      }

      throw new Error(`Unexpected statement: ${statement}`);
    }) as never);

    tx.eventChatState.upsert.mockImplementation((async () => {
      order.push('tx: write');

      return { id: 'state-1' };
    }) as never);
    tx.eventChatState.update.mockImplementation((async () => {
      order.push('tx: write');

      return { id: 'state-1' };
    }) as never);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('muting', () => {
    it("reads the caller's access and the target's facts on the plain client, then takes the caller's locks, then the target's row, and judges again under them", async () => {
      await mute(SOON);

      expect(order).toEqual([
        'db: caller access',
        'db: target',
        'transaction opens',
        'tx: lock caller user',
        'tx: lock event',
        'tx: lock caller attendee',
        'tx: caller access',
        'tx: lock target attendee',
        'tx: target',
        'tx: write',
        'transaction ends',
        'emit',
      ]);
    });

    it("locks the target's attendee row FOR NO KEY UPDATE by its id and the event, so it takes turns with the target's own send", async () => {
      await mute(SOON);

      const statement = tx.$queryRaw.mock.calls
        .map(([query]) => query as Prisma.Sql)
        .find((query) => /FOR NO KEY UPDATE/.test(rawQueryText(query)));

      expect(statement?.values).toEqual(['target-1', 'event-1']);
    });

    it('writes the host mute on the target’s chat state, set now, with the end it was given, and answers it', async () => {
      const answer = await mute(SOON);

      expect(tx.eventChatState.upsert).toHaveBeenCalledWith({
        where: { attendeeId: 'target-1' },
        create: { attendeeId: 'target-1', hostMutedAt: NOW, hostMutedUntil: SOON },
        update: { hostMutedAt: NOW, hostMutedUntil: SOON },
        select: { id: true },
      });
      expect(answer).toEqual({
        attendeeId: 'target-1',
        mutedAt: NOW,
        mutedUntil: SOON,
        user: { id: 'user-2', username: 'una', displayName: 'Una', avatarUrl: null },
      });
    });

    it.each([[undefined], [null]])('holds until it is lifted when the end is %p', async (until) => {
      const answer = await mute(until);

      expect(tx.eventChatState.upsert.mock.calls[0][0].create).toMatchObject({
        hostMutedAt: NOW,
        hostMutedUntil: null,
      });
      expect(answer.mutedUntil).toBeNull();
    });

    it('announces the new host mute once the transaction has ended, with the attendee, the event and the user, and no text', async () => {
      await mute(SOON);

      expect(emitter.emit).toHaveBeenCalledTimes(1);
      const [name, event] = emitter.emit.mock.calls[0] as [string, ChatHostMutedEvent];
      const ids = { id: 'target-1', eventId: 'event-1', userId: 'user-2' };

      expect(name).toBe('event.chat.host_muted');
      expect(event).toBeInstanceOf(ChatHostMutedEvent);
      expect(event.before).toEqual({ ...ids, hostMutedAt: null, hostMutedUntil: null });
      expect(event.after).toEqual({ ...ids, hostMutedAt: NOW, hostMutedUntil: SOON });
      expect(event.initiatedAt).toEqual(NOW);
      expect(new Reflector().get(Auditable, ChatHostMutedEvent)).not.toBe(false);
    });

    it('announces nothing when the transaction fails', async () => {
      tx.eventChatState.upsert.mockRejectedValue(new Error('the write failed'));

      await expect(mute(SOON)).rejects.toThrow('the write failed');
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    describe('again, over one that holds', () => {
      it('writes nothing and announces nothing for the same end, and answers the host mute as it stands', async () => {
        targetRow = target(mutedFrom(EARLIER, SOON));
        targetRowUnderLock = target(mutedFrom(EARLIER, SOON));

        const answer = await mute(SOON);

        nothingWritten();
        expect(answer).toMatchObject({ attendeeId: 'target-1', mutedAt: EARLIER, mutedUntil: SOON });
      });

      it('writes nothing and announces nothing for no end, over one with no end', async () => {
        targetRow = target(mutedFrom(EARLIER, null));
        targetRowUnderLock = target(mutedFrom(EARLIER, null));

        const answer = await mute(null);

        nothingWritten();
        expect(answer).toMatchObject({ mutedAt: EARLIER, mutedUntil: null });
      });

      it('changes the end, keeps when it was set, and announces the change', async () => {
        targetRow = target(mutedFrom(EARLIER, SOON));
        targetRowUnderLock = target(mutedFrom(EARLIER, SOON));

        const answer = await mute(LATER);

        expect(tx.eventChatState.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            update: { hostMutedAt: EARLIER, hostMutedUntil: LATER },
            create: expect.objectContaining({ hostMutedAt: EARLIER, hostMutedUntil: LATER }),
          }),
        );
        expect(answer).toMatchObject({ mutedAt: EARLIER, mutedUntil: LATER });

        const [name, event] = emitter.emit.mock.calls[0] as [string, ChatHostMutedEvent];
        const ids = { id: 'target-1', eventId: 'event-1', userId: 'user-2' };

        expect(name).toBe('event.chat.host_muted');
        expect(event.before).toEqual({ ...ids, hostMutedAt: EARLIER, hostMutedUntil: SOON });
        expect(event.after).toEqual({ ...ids, hostMutedAt: EARLIER, hostMutedUntil: LATER });
      });

      it('lifts the end of one that held until it was lifted, and announces it', async () => {
        targetRow = target(mutedFrom(EARLIER, null));
        targetRowUnderLock = target(mutedFrom(EARLIER, null));

        await mute(SOON);

        expect(tx.eventChatState.upsert.mock.calls[0][0].update).toEqual({
          hostMutedAt: EARLIER,
          hostMutedUntil: SOON,
        });
        expect(emitter.emit).toHaveBeenCalledTimes(1);
      });

      // The row read outside the transaction is out of date once someone else's
      // host mute has committed ahead of this one: only what is read
      // under the lock decides.
      it('judges the host mute under the lock, not as the plain read found it', async () => {
        targetRow = target();
        targetRowUnderLock = target(mutedFrom(EARLIER, SOON));

        await mute(SOON);

        nothingWritten();
      });
    });

    describe('over one that has ended', () => {
      it('sets a new start, and announces the host mute as new', async () => {
        targetRow = target(mutedFrom(EARLIER, ENDED));
        targetRowUnderLock = target(mutedFrom(EARLIER, ENDED));

        const answer = await mute(SOON);

        expect(tx.eventChatState.upsert.mock.calls[0][0].update).toEqual({ hostMutedAt: NOW, hostMutedUntil: SOON });
        expect(answer.mutedAt).toEqual(NOW);

        const [, event] = emitter.emit.mock.calls[0] as [string, ChatHostMutedEvent];

        expect(event.before).toMatchObject({ hostMutedAt: null, hostMutedUntil: null });
        expect(event.after).toMatchObject({ hostMutedAt: NOW, hostMutedUntil: SOON });
      });

      // The plain read finds it holding, and the wait for the lock outlasts it.
      it('reads one that ended while the write waited for the lock as ended', async () => {
        const afterEnd = new Date(SOON.getTime() + 1);
        targetRow = target(mutedFrom(EARLIER, SOON));
        targetRowUnderLock = target(mutedFrom(EARLIER, SOON));

        const defaultQueryRaw = tx.$queryRaw.getMockImplementation();
        tx.$queryRaw.mockImplementation((async (query: unknown) => {
          const result = await defaultQueryRaw?.(query as never);

          if (/FROM event_attendees WHERE id = \? AND event_id = \? FOR NO KEY UPDATE$/.test(rawQueryText(query))) {
            jest.setSystemTime(afterEnd);
          }

          return result;
        }) as never);

        const answer = await mute(LATER);

        expect(tx.eventChatState.upsert.mock.calls[0][0].update).toEqual({
          hostMutedAt: afterEnd,
          hostMutedUntil: LATER,
        });
        expect(answer.mutedAt).toEqual(afterEnd);
      });
    });

    describe('refusals', () => {
      it.each([
        [
          'an event organizer',
          participant({
            id: 'host-attendee-1',
            role: { role: { name: SystemRole.EventOrganizer, permissions: [READ, POST] } },
          }),
        ],
        ['a participant', participant({ id: 'host-attendee-1' })],
        [
          'a spectator',
          participant({
            id: 'host-attendee-1',
            role: { role: { name: SystemRole.EventSpectator, permissions: [READ] } },
          }),
        ],
      ])(
        'refuses %s, who does not moderate, with 403 EVENT_CHAT_MUTE_NOT_ALLOWED, and reads no target',
        async (_who, row) => {
          callerRow = row;

          await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_MUTE_NOT_ALLOWED'));
          expect(order).toEqual(['db: caller access']);
          nothingTouched();
        },
      );

      // An Owner, an Admin or a Moderator who is no attendee has no row, which the
      // access function answers as for anyone: ADR 0009.
      it('refuses a caller with no attendee row, an Owner, Admin or Moderator included, with 404 EVENT_CHAT_NOT_FOUND', async () => {
        callerRow = null;

        await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
        nothingTouched();
      });

      it.each([
        ['a missing actor', null],
        ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: 'host-1' } as Actor],
        ['an anonymous user', { kind: 'anonymous', userId: 'host-1' } as Actor],
      ])('refuses %s with 403 EVENT_CHAT_USER_REQUIRED before reading anything', async (_who, actor) => {
        await expect(mute(SOON, actor)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_USER_REQUIRED'));
        expect(order).toEqual([]);
        nothingTouched();
      });

      it('refuses an attendee who is not on this event with 404 EVENT_CHAT_ATTENDEE_NOT_FOUND', async () => {
        targetRow = null;

        await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_ATTENDEE_NOT_FOUND'));
        nothingTouched();
      });

      // The facts' where leaves out a removed attendee, one on an event that isn't live, and one of another event.
      it("reads the target by its id, on this event, leaving out one a host removed, as the chat's own facts do", async () => {
        await mute(SOON);

        const [{ where }] = db.eventAttendee.findFirst.mock.calls[1] as [{ where: object }];

        expect(where).toMatchObject({ id: 'target-1', eventId: 'event-1', removedAt: null });
      });

      it('refuses a guest with no account with 404 EVENT_CHAT_ATTENDEE_NOT_FOUND', async () => {
        targetRow = target({ userId: null, user: null });

        await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_ATTENDEE_NOT_FOUND'));
        nothingTouched();
      });

      it.each([
        ['a host', SystemRole.EventHost],
        ['a co-host', SystemRole.EventCoHost],
        ['an event moderator', SystemRole.EventModerator],
      ])('refuses %s as the target with 409 EVENT_CHAT_ATTENDEE_NOT_MUTABLE, and locks nothing', async (_who, name) => {
        targetRow = target({ role: { role: { name, permissions: [READ, POST, MODERATE] } } });

        await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE'));
        nothingTouched();
      });

      // Whether the target moderates is the grant, never the role's name: an
      // Owner who takes the grant from the event moderator makes them mutable, and one
      // who gives it to the participant role makes participants not.
      it('judges whether the target moderates from the role’s grants, not its name', async () => {
        targetRow = target({ role: { role: { name: SystemRole.EventModerator, permissions: [READ, POST] } } });
        targetRowUnderLock = targetRow;

        await expect(mute(SOON)).resolves.toMatchObject({ attendeeId: 'target-1' });

        targetRow = target({
          role: { role: { name: SystemRole.EventParticipant, permissions: [READ, POST, MODERATE] } },
        });

        await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE'));
      });

      it('refuses the caller as the target with 409 EVENT_CHAT_ATTENDEE_NOT_MUTABLE', async () => {
        targetRow = { ...moderating(), userId: 'host-1', user: USER };

        await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE'));
        nothingTouched();
      });

      it.each([
        ['now', NOW],
        ['a time that has passed', EARLIER],
      ])('refuses an end of %s with 400 EVENT_CHAT_MUTE_END_PAST', async (_when, until) => {
        await expect(mute(until)).rejects.toMatchObject(refusal(Http.BadRequest, 'EVENT_CHAT_MUTE_END_PAST'));
        nothingTouched();
      });

      it('answers the refusals in this order: a caller who doesn’t moderate, no such attendee, a target who moderates, a past end', async () => {
        callerRow = participant({ id: 'host-attendee-1' });
        targetRow = null;
        await expect(mute(EARLIER)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_MUTE_NOT_ALLOWED'));

        callerRow = moderating();
        await expect(mute(EARLIER)).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_ATTENDEE_NOT_FOUND'));

        targetRow = target({ role: { role: { name: SystemRole.EventHost, permissions: [READ, POST, MODERATE] } } });
        await expect(mute(EARLIER)).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE'));

        targetRow = target();
        await expect(mute(EARLIER)).rejects.toMatchObject(refusal(Http.BadRequest, 'EVENT_CHAT_MUTE_END_PAST'));
      });

      describe('under the locks', () => {
        it('refuses a target a host removed since the plain read, and writes nothing', async () => {
          targetRowUnderLock = null;

          await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_ATTENDEE_NOT_FOUND'));
          expect(order).toContain('tx: lock target attendee');
          nothingWritten();
        });

        it('refuses when the target’s row is not there to lock', async () => {
          targetLockable = false;

          await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_ATTENDEE_NOT_FOUND'));
          expect(order).not.toContain('tx: target');
          nothingWritten();
        });

        it('refuses a caller who stopped moderating since the plain read', async () => {
          const rows = [moderating(), participant({ id: 'host-attendee-1' })];
          db.eventAttendee.findFirst.mockImplementation((async ({ where }: { where: { id?: string } }) =>
            where.id === undefined ? rows[0] : targetRow) as never);
          tx.eventAttendee.findFirst.mockImplementation((async ({ where }: { where: { id?: string } }) =>
            where.id === undefined ? rows[1] : targetRowUnderLock) as never);

          await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_MUTE_NOT_ALLOWED'));
          nothingWritten();
        });

        it('refuses a target who came to moderate since the plain read', async () => {
          targetRowUnderLock = target({
            role: { role: { name: SystemRole.EventHost, permissions: [READ, POST, MODERATE] } },
          });

          await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE'));
          nothingWritten();
        });

        it('refuses a caller removed since the plain read, as the lock reads them', async () => {
          tx.$queryRaw.mockImplementation((async (query: unknown) =>
            /FROM event_attendees WHERE event_id = \? AND user_id = \?/.test(rawQueryText(query)) ? [] : []) as never);

          await expect(mute(SOON)).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
          nothingWritten();
        });
      });
    });

    // Two attendees who moderate the chat, giving each other a host mute at once, would each lock their own row as
    // a share, then each wait to lock the other's row for update: a deadlock. A target who moderates is refused before
    // anything is locked, on a read that takes no lock, so neither ever waits on the other (#1552).
    describe('two attendees who moderate the chat giving each other a host mute', () => {
      it('answers each 409, and neither takes a lock on the other’s row, or opens a transaction', async () => {
        // Each moderates the chat, and each is the other's target. Both reads settle before either
        // call goes on, so each is refused on facts the other's row can't change.
        const hostOneRow = { ...moderating({ id: 'host-attendee-1' }), userId: 'host-1', user: USER };
        const hostTwoRow = { ...moderating({ id: 'host-attendee-2' }), userId: 'host-2', user: USER };
        const rowsById = new Map([
          ['host-attendee-1', hostOneRow],
          ['host-attendee-2', hostTwoRow],
        ]);
        const rowsByUserId = new Map([
          ['host-1', hostOneRow],
          ['host-2', hostTwoRow],
        ]);

        db.eventAttendee.findFirst.mockImplementation((async ({
          where,
        }: {
          where: { id?: string; userId?: string };
        }) => {
          if (where.id !== undefined) {
            order.push('db: target');

            return rowsById.get(where.id) ?? null;
          }

          order.push('db: caller access');

          return where.userId === undefined ? null : (rowsByUserId.get(where.userId) ?? null);
        }) as never);

        const first = service.mute(HOST, 'event-1', 'host-attendee-2', { until: SOON.toISOString() });
        const second = service.mute({ kind: 'user', userId: 'host-2' }, 'event-1', 'host-attendee-1', {
          until: SOON.toISOString(),
        });
        first.catch((error: unknown) => thrown.push(error));
        second.catch((error: unknown) => thrown.push(error));

        await expect(first).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE'));
        await expect(second).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE'));

        expect(db.$transaction).not.toHaveBeenCalled();
        expect(db.$queryRaw).not.toHaveBeenCalled();
        expect(tx.$queryRaw).not.toHaveBeenCalled();
        expect(order).not.toContain('tx: lock target attendee');
        expect(order).not.toContain('tx: lock caller attendee');
        nothingTouched();
      });
    });

    it('works with the chat off, and in a cancelled or archived event, since the caller moderates', async () => {
      const closed = {
        cancelledAt: new Date(0),
        archivedAt: new Date(0),
        policy: {
          chatEnabled: false,
          chatReadAccess: 'AllAttendees',
          chatPostAccess: 'AllAttendees',
          chatSpectatorsMayPost: false,
        },
      };
      callerRow = moderating({ event: closed });
      targetRow = target({ event: closed });
      targetRowUnderLock = target({ event: closed });

      await expect(mute(SOON)).resolves.toMatchObject({ attendeeId: 'target-1', mutedUntil: SOON });
      expect(tx.eventChatState.upsert).toHaveBeenCalledTimes(1);
    });
  });

  describe('unmuting', () => {
    const MUTED = mutedFrom(EARLIER, SOON);

    it('takes the same locks, in the same order, as a host mute does', async () => {
      targetRow = target(MUTED);
      targetRowUnderLock = target(MUTED);

      await unmute();

      expect(order).toEqual([
        'db: caller access',
        'db: target',
        'transaction opens',
        'tx: lock caller user',
        'tx: lock event',
        'tx: lock caller attendee',
        'tx: caller access',
        'tx: lock target attendee',
        'tx: target',
        'tx: write',
        'transaction ends',
        'emit',
      ]);
    });

    it('clears both columns and announces the lifting, with the host mute as it stood', async () => {
      targetRow = target(MUTED);
      targetRowUnderLock = target(MUTED);

      await unmute();

      expect(tx.eventChatState.update).toHaveBeenCalledWith({
        where: { attendeeId: 'target-1' },
        data: { hostMutedAt: null, hostMutedUntil: null },
        select: { id: true },
      });

      const [name, event] = emitter.emit.mock.calls[0] as [string, ChatHostUnmutedEvent];
      const ids = { id: 'target-1', eventId: 'event-1', userId: 'user-2' };

      expect(name).toBe('event.chat.host_unmuted');
      expect(event).toBeInstanceOf(ChatHostUnmutedEvent);
      expect(event.before).toEqual({ ...ids, hostMutedAt: EARLIER, hostMutedUntil: SOON });
      expect(event.after).toEqual({ ...ids, hostMutedAt: null, hostMutedUntil: null });
      expect(new Reflector().get(Auditable, ChatHostUnmutedEvent)).not.toBe(false);
    });

    it('lifts one that holds until it is lifted', async () => {
      targetRow = target(mutedFrom(EARLIER, null));
      targetRowUnderLock = targetRow;

      await unmute();

      expect(tx.eventChatState.update).toHaveBeenCalledTimes(1);
      expect(emitter.emit).toHaveBeenCalledTimes(1);
    });

    it('answers for someone with no host mute, and writes and announces nothing', async () => {
      await expect(unmute()).resolves.toBeUndefined();

      nothingWritten();
    });

    it('answers for someone whose chat state holds no host mute, and writes and announces nothing', async () => {
      targetRow = target({ chatState: { hostMutedAt: null, hostMutedUntil: null } });
      targetRowUnderLock = targetRow;

      await expect(unmute()).resolves.toBeUndefined();

      nothingWritten();
    });

    it('answers for a host mute that has ended, and writes and announces nothing', async () => {
      targetRow = target(mutedFrom(EARLIER, ENDED));
      targetRowUnderLock = targetRow;

      await expect(unmute()).resolves.toBeUndefined();

      nothingWritten();
    });

    it('judges the host mute under the lock: one a concurrent unmute already lifted is not lifted twice', async () => {
      targetRow = target(MUTED);
      targetRowUnderLock = target();

      await unmute();

      nothingWritten();
    });

    it('refuses someone who does not moderate with 403 EVENT_CHAT_MUTE_NOT_ALLOWED before reading a target', async () => {
      callerRow = participant({ id: 'host-attendee-1' });

      await expect(unmute()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_MUTE_NOT_ALLOWED'));
      expect(order).toEqual(['db: caller access']);
      nothingTouched();
    });

    it('refuses an attendee who is not on this event, a removed one and a guest with 404 EVENT_CHAT_ATTENDEE_NOT_FOUND', async () => {
      targetRow = null;
      await expect(unmute()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_ATTENDEE_NOT_FOUND'));

      targetRow = target({ userId: null, user: null });
      await expect(unmute()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_ATTENDEE_NOT_FOUND'));
      nothingTouched();
    });

    it('refuses someone who moderates as the target with 409 EVENT_CHAT_ATTENDEE_NOT_MUTABLE, and locks nothing', async () => {
      targetRow = target({ role: { role: { name: SystemRole.EventHost, permissions: [READ, POST, MODERATE] } } });

      await expect(unmute()).rejects.toMatchObject(refusal(Http.Conflict, 'EVENT_CHAT_ATTENDEE_NOT_MUTABLE'));
      nothingTouched();
    });

    it('refuses a target a host removed since the plain read, and writes nothing', async () => {
      targetRowUnderLock = null;

      await expect(unmute()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_ATTENDEE_NOT_FOUND'));
      nothingWritten();
    });
  });

  describe('listing', () => {
    const state = (attendeeId: string, hostMutedAt: Date, hostMutedUntil: Date | null, id = attendeeId) => ({
      attendeeId,
      hostMutedAt,
      hostMutedUntil,
      attendee: { user: { ...USER, id } },
    });

    it('lists the host mutes that hold now, newest first, with the user the chat names, unpaged', async () => {
      db.eventChatState.findMany.mockResolvedValue([
        state('a-2', SOON, null, 'user-9'),
        state('a-1', EARLIER, LATER),
      ] as never);

      await expect(list()).resolves.toEqual([
        {
          attendeeId: 'a-2',
          mutedAt: SOON,
          mutedUntil: null,
          user: { id: 'user-9', username: 'una', displayName: 'Una', avatarUrl: null },
        },
        {
          attendeeId: 'a-1',
          mutedAt: EARLIER,
          mutedUntil: LATER,
          user: { id: 'a-1', username: 'una', displayName: 'Una', avatarUrl: null },
        },
      ]);

      const [query] = db.eventChatState.findMany.mock.calls[0] as [Record<string, unknown>];

      expect(query).toMatchObject({ orderBy: [{ hostMutedAt: 'desc' }, { id: 'desc' }] });
      expect(query).not.toHaveProperty('take');
      expect(query).not.toHaveProperty('skip');
    });

    // Only what holds now: set, and with no end or an end still ahead. One of an attendee
    // a host removed, one whose account is gone and one of an event that isn't live are left out.
    it('asks for the host mutes that hold now, of attendees a host has not removed', async () => {
      db.eventChatState.findMany.mockResolvedValue([] as never);

      await list();

      const [query] = db.eventChatState.findMany.mock.calls[0] as [{ where: object }];

      expect(query.where).toEqual({
        hostMutedAt: { not: null },
        OR: [{ hostMutedUntil: null }, { hostMutedUntil: { gt: NOW } }],
        attendee: { is: expect.objectContaining({ eventId: 'event-1', removedAt: null, userId: { not: null } }) },
      });
    });

    // A host mute on someone who later came to moderate can't be lifted (that answer is 409, to
    // keep two attendees who moderate the chat from locking each other), so the list doesn't offer it. The grant is
    // read as `chatAccess` reads it, never from a role's name.
    it('leaves out an attendee whose event role holds the delete-any grant, read from the grants and not the role’s name', async () => {
      db.eventChatState.findMany.mockResolvedValue([] as never);

      await list();

      const [query] = db.eventChatState.findMany.mock.calls[0] as [{ where: { attendee: { is: { NOT?: unknown } } } }];

      expect(query.where.attendee.is.NOT).toEqual({
        role: {
          is: {
            role: {
              is: {
                permissions: {
                  some: {
                    revokedAt: null,
                    permission: { is: { slug: 'delete:event_chat_message', retiredAt: null, inverted: false } },
                  },
                },
              },
            },
          },
        },
      });
      expect(JSON.stringify(query.where)).not.toMatch(/"name"/);
    });

    it('refuses someone who does not moderate with 403 EVENT_CHAT_MUTE_NOT_ALLOWED, and reads nothing', async () => {
      callerRow = participant({ id: 'host-attendee-1' });

      await expect(list()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_MUTE_NOT_ALLOWED'));
      expect(db.eventChatState.findMany).not.toHaveBeenCalled();
    });

    it('refuses a caller with no attendee row with 404 EVENT_CHAT_NOT_FOUND', async () => {
      callerRow = null;

      await expect(list()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
      expect(db.eventChatState.findMany).not.toHaveBeenCalled();
    });

    it('refuses an API key with 403 EVENT_CHAT_USER_REQUIRED', async () => {
      await expect(list({ kind: 'apiKey', apiKeyId: 'key-1', userId: 'host-1' })).rejects.toMatchObject(
        refusal(Http.Forbidden, 'EVENT_CHAT_USER_REQUIRED'),
      );
    });
  });
});
