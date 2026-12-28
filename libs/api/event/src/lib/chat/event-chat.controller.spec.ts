import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import { ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { AbilityService, CHECK_POLICIES_KEY, ScopeComposer } from '@bge/permissions';
import { ListScopeNotComposedError } from '@bge/shared';
import type { MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb } from '@bge/testing';
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import { ClsServiceManager } from 'nestjs-cls';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { ChatMessageService } from './chat-message.service';
import { OwnChatMuteController } from './chat-mute-own/own-chat-mute.controller';
import { OwnChatMuteService } from './chat-mute-own/own-chat-mute.service';
import type { ChatHistoryDto } from './dto/chat-history.dto';
import type { ChatMessageDto } from './dto/chat-message.dto';
import { EventChatController } from './event-chat.controller';
import { ChatListController } from './list/chat-list.controller';
import { ChatMuteController } from './mute/chat-mute.controller';
import { ChatMuteService } from './mute/chat-mute.service';
import { ChatReactionController } from './reaction/chat-reaction.controller';
import { ChatReactionService } from './reaction/chat-reaction.service';
import { ChatStandingService } from './read-position/chat-standing.service';
import { ReadPositionController } from './read-position/read-position.controller';
import { ReadPositionService } from './read-position/read-position.service';

const USER: Actor = { kind: 'user', userId: 'user-1' };

const CHAT_MESSAGE: ChatMessageDto = {
  id: 'message-1',
  eventId: 'event-1',
  sequence: 7,
  revision: 1,
  body: 'the quick brown fox',
  author: { id: 'user-1', username: 'uma', displayName: 'Uma', avatarUrl: null },
  replyTo: null,
  occurrence: null,
  mentions: [],
  reactions: [],
  clientRequestId: null,
  createdAt: new Date('2026-11-26T12:00:00.000Z'),
  editedAt: null,
  deletedAt: null,
};

const HISTORY: ChatHistoryDto = {
  messages: [CHAT_MESSAGE],
  pagination: { hasMore: false, limit: 25 },
};

/** The routes' own methods, which the metadata specs and the enumeration read. */
const routeNames = (): string[] =>
  Object.getOwnPropertyNames(EventChatController.prototype).filter(
    (name) =>
      name !== 'constructor' &&
      typeof Object.getOwnPropertyDescriptor(EventChatController.prototype, name)?.value === 'function',
  );

describe('EventChatController (#1545)', () => {
  let controller: EventChatController;
  let service: jest.Mocked<Pick<ChatMessageService, 'send' | 'history' | 'edit' | 'remove'>>;
  let auditContext: jest.Mocked<Pick<AuditContextService, 'getActor'>>;

  beforeEach(async () => {
    service = { send: jest.fn(), history: jest.fn(), edit: jest.fn(), remove: jest.fn() };
    auditContext = { getActor: jest.fn().mockReturnValue(USER) };

    const { module } = await createTestingModuleWithDb({
      controllers: [EventChatController],
      providers: [
        { provide: ChatMessageService, useValue: service },
        { provide: AuditContextService, useValue: auditContext },
      ],
    });

    controller = module.get(EventChatController);
  });

  afterEach(() => jest.clearAllMocks());

  describe('the routes', () => {
    const route = (name: keyof EventChatController) => {
      const handler = EventChatController.prototype[name];

      return {
        method: Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod,
        path: Reflect.getMetadata(PATH_METADATA, handler) as string,
      };
    };

    it('serves the event chat under the event', () => {
      expect(Reflect.getMetadata(PATH_METADATA, EventChatController)).toBe('events/:eventId/chat/messages');
    });

    it('names a route for each of the history, the send, the edit and the delete', () => {
      expect(route('getMessages')).toEqual({ method: RequestMethod.GET, path: '/' });
      expect(route('sendMessage')).toEqual({ method: RequestMethod.POST, path: '/' });
      expect(route('editMessage')).toEqual({ method: RequestMethod.PATCH, path: ':messageId' });
      expect(route('deleteMessage')).toEqual({ method: RequestMethod.DELETE, path: ':messageId' });
    });
  });

  // Nest answers a POST 201 and the others 200 unless a route sets its own
  // code, so none may: the send is the one create.
  it('sets no status of its own on any route', () => {
    for (const name of routeNames()) {
      const handler: unknown = Object.getOwnPropertyDescriptor(EventChatController.prototype, name)?.value;

      expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler as object)).toBeUndefined();
    }
  });

  describe('getMessages', () => {
    it("passes the caller's actor, the event and the query, and answers the page as the service gave it", async () => {
      service.history.mockResolvedValue(HISTORY);
      const query = { before: 40, limit: 10 };

      const result = await firstValueFrom(controller.getMessages('event-1', query));

      expect(service.history).toHaveBeenCalledWith(USER, 'event-1', query);
      expect(result).toEqual({ messages: HISTORY.messages, pagination: HISTORY.pagination });
    });

    // The service composes the `EventChatMessage` scope for the page it reads;
    // the controller is where the guard checks for it, under the type the
    // service composed. A route that served a page without composing it, or one
    // that passed a sibling's type, answers 500 here, and `Unscoped` would
    // switch the guard off without a sound.
    it('builds its page under the EventChatMessage scope guard', async () => {
      service.history.mockResolvedValue(HISTORY);

      const page = ClsServiceManager.getClsService().runWith({}, () =>
        firstValueFrom(controller.getMessages('event-1', {})),
      );

      await expect(page).rejects.toThrow(ListScopeNotComposedError);
      await expect(page).rejects.toThrow(`intrinsic scope for '${ResourceType.EventChatMessage}'`);
    });

    it('lets the service refuse before it asks about the scope', async () => {
      const refusal = new Error('refused');
      service.history.mockRejectedValue(refusal);

      const page = ClsServiceManager.getClsService().runWith({}, () =>
        firstValueFrom(controller.getMessages('event-1', {})),
      );

      await expect(page).rejects.toBe(refusal);
    });
  });

  describe('sendMessage', () => {
    it("passes the caller's actor, the event and the body, and answers the message with its text", async () => {
      service.send.mockResolvedValue(CHAT_MESSAGE);
      const dto = { body: 'the quick brown fox', clientRequestId: 'key-1' };

      const result = await firstValueFrom(controller.sendMessage('event-1', dto));

      expect(service.send).toHaveBeenCalledWith(USER, 'event-1', dto);
      expect(result).toEqual({ message: t('success.event_chat.sent'), chatMessage: CHAT_MESSAGE });
    });
  });

  describe('editMessage', () => {
    it("passes the caller's actor, the event, the message and the body, and answers the message with its text", async () => {
      service.edit.mockResolvedValue(CHAT_MESSAGE);

      const result = await firstValueFrom(controller.editMessage('event-1', 'message-1', { body: 'a new text' }));

      expect(service.edit).toHaveBeenCalledWith(USER, 'event-1', 'message-1', { body: 'a new text' });
      expect(result).toEqual({ message: t('success.event_chat.edited'), chatMessage: CHAT_MESSAGE });
    });
  });

  describe('deleteMessage', () => {
    it("passes the caller's actor, the event and the message, and answers the placeholder with its text", async () => {
      const placeholder = { ...CHAT_MESSAGE, body: null, deletedAt: new Date('2026-11-26T12:10:00.000Z') };
      service.remove.mockResolvedValue(placeholder);

      const result = await firstValueFrom(controller.deleteMessage('event-1', 'message-1'));

      expect(service.remove).toHaveBeenCalledWith(USER, 'event-1', 'message-1');
      expect(result).toEqual({ message: t('success.event_chat.deleted'), chatMessage: placeholder });
    });
  });

  it("takes each route's actor from the request when it runs, not once", async () => {
    const actors: Actor[] = [1, 2, 3, 4].map((n) => ({ kind: 'user', userId: `user-${n}` }));
    auditContext.getActor.mockReturnValueOnce(actors[0]).mockReturnValueOnce(actors[1]);
    auditContext.getActor.mockReturnValueOnce(actors[2]).mockReturnValueOnce(actors[3]);
    service.history.mockResolvedValue(HISTORY);
    service.send.mockResolvedValue(CHAT_MESSAGE);
    service.edit.mockResolvedValue(CHAT_MESSAGE);
    service.remove.mockResolvedValue(CHAT_MESSAGE);

    await firstValueFrom(controller.getMessages('event-1', {}));
    await firstValueFrom(controller.sendMessage('event-1', { body: 'hello' }));
    await firstValueFrom(controller.editMessage('event-1', 'message-1', { body: 'hello' }));
    await firstValueFrom(controller.deleteMessage('event-1', 'message-1'));

    expect(service.history.mock.calls[0][0]).toBe(actors[0]);
    expect(service.send.mock.calls[0][0]).toBe(actors[1]);
    expect(service.edit.mock.calls[0][0]).toBe(actors[2]);
    expect(service.remove.mock.calls[0][0]).toBe(actors[3]);
  });

  // `chatAccess` decides, so a route-level check could only refuse, with an
  // uncoded 403, someone it would admit or refuse with its own code, such as an
  // API key (ADR 0009). Nothing may be added to a route later without this
  // failing. The host mute's routes (#1552), the reaction routes (#1548), the
  // read position route (#1550), the list of event chats (#1874) and the chat
  // mute's routes (#1551) are chat routes too.
  describe.each([
    ['EventChatController', EventChatController, 4],
    ['ChatMuteController', ChatMuteController, 3],
    ['ChatReactionController', ChatReactionController, 2],
    ['ReadPositionController', ReadPositionController, 1],
    ['ChatListController', ChatListController, 1],
    ['OwnChatMuteController', OwnChatMuteController, 2],
  ] as const)('no policy check on %s', (_name, Controller, routes) => {
    const handlersOf = (): unknown[] =>
      Object.getOwnPropertyNames(Controller.prototype)
        .filter(
          (name) =>
            name !== 'constructor' &&
            typeof Object.getOwnPropertyDescriptor(Controller.prototype, name)?.value === 'function',
        )
        .map((name) => Object.getOwnPropertyDescriptor(Controller.prototype, name)?.value);

    it('has no guard and no policy on the class', () => {
      expect(Reflect.getMetadata(GUARDS_METADATA, Controller)).toBeUndefined();
      expect(Reflect.getMetadata(CHECK_POLICIES_KEY, Controller)).toBeUndefined();
    });

    it('has no guard and no policy on any route', () => {
      const handlers = handlersOf();

      expect(handlers.length).toBeGreaterThanOrEqual(routes);

      for (const handler of handlers) {
        expect(Reflect.getMetadata(GUARDS_METADATA, handler as object)).toBeUndefined();
        expect(Reflect.getMetadata(CHECK_POLICIES_KEY, handler as object)).toBeUndefined();
      }
    });
  });
});

/**
 * Every route, called through the real controller and the real service, for a
 * user who is no attendee of the event. Each is refused 404
 * `EVENT_CHAT_NOT_FOUND`, which the chat's access function answers from the
 * attendee row alone. A route added later without that check fails here, or
 * has no call below and fails the completeness check (#1545).
 */
describe('EventChatController: a caller who is no attendee (#1545)', () => {
  let controller: EventChatController;
  let attendeeLookup: MockDatabaseService['eventAttendee']['findFirst'];

  beforeEach(async () => {
    const { module, db } = await createTestingModuleWithDb({
      controllers: [EventChatController],
      providers: [
        ChatMessageService,
        ScopeComposer,
        { provide: AbilityService, useValue: createMockAbilityService() },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(USER) } },
      ],
    });

    attendeeLookup = db.eventAttendee.findFirst;
    attendeeLookup.mockResolvedValue(null);
    controller = module.get(EventChatController);
  });

  it('refuses every route with EVENT_CHAT_NOT_FOUND', async () => {
    const calls: Record<string, () => Promise<unknown>> = {
      getMessages: () => firstValueFrom(controller.getMessages('event-1', {})),
      sendMessage: () => firstValueFrom(controller.sendMessage('event-1', { body: 'hello' })),
      editMessage: () => firstValueFrom(controller.editMessage('event-1', 'message-1', { body: 'hello' })),
      deleteMessage: () => firstValueFrom(controller.deleteMessage('event-1', 'message-1')),
    };
    const names = routeNames();

    expect(names.length).toBeGreaterThanOrEqual(4);
    expect([...names].sort()).toEqual(Object.keys(calls).sort());

    for (const name of names) {
      await expect(calls[name]()).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ code: 'EVENT_CHAT_NOT_FOUND' }),
      });
    }

    expect(attendeeLookup).toHaveBeenCalledTimes(names.length);
  });
});

/**
 * The host mute's routes, called through the real controller and the real
 * service, for a user who is no attendee of the event: each is refused 404
 * `EVENT_CHAT_NOT_FOUND`, as the chat's own routes are, so an Owner, Admin or
 * Moderator who doesn't attend is turned away too (ADR 0009, #1552).
 */
describe('ChatMuteController: a caller who is no attendee (#1552)', () => {
  let controller: ChatMuteController;
  let attendeeLookup: MockDatabaseService['eventAttendee']['findFirst'];

  beforeEach(async () => {
    const { module, db } = await createTestingModuleWithDb({
      controllers: [ChatMuteController],
      providers: [
        ChatMuteService,
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(USER) } },
      ],
    });

    attendeeLookup = db.eventAttendee.findFirst;
    attendeeLookup.mockResolvedValue(null);
    controller = module.get(ChatMuteController);
  });

  it('refuses every route with EVENT_CHAT_NOT_FOUND', async () => {
    const calls: Record<string, () => Promise<unknown>> = {
      getMutes: () => firstValueFrom(controller.getMutes('event-1')),
      muteAttendee: () => firstValueFrom(controller.muteAttendee('event-1', 'attendee-2', {})),
      unmuteAttendee: () => firstValueFrom(controller.unmuteAttendee('event-1', 'attendee-2')),
    };
    const names = Object.getOwnPropertyNames(ChatMuteController.prototype).filter((name) => name !== 'constructor');

    expect([...names].sort()).toEqual(Object.keys(calls).sort());

    for (const name of names) {
      await expect(calls[name]()).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ code: 'EVENT_CHAT_NOT_FOUND' }),
      });
    }

    expect(attendeeLookup).toHaveBeenCalledTimes(names.length);
  });
});

/**
 * The reaction routes, called through the real controller and the real
 * service, for a user who is no attendee of the event: each is refused 404
 * `EVENT_CHAT_NOT_FOUND`, as the chat's own routes are (#1548).
 */
describe('ChatReactionController: a caller who is no attendee (#1548)', () => {
  let controller: ChatReactionController;
  let attendeeLookup: MockDatabaseService['eventAttendee']['findFirst'];

  beforeEach(async () => {
    const { module, db } = await createTestingModuleWithDb({
      controllers: [ChatReactionController],
      providers: [
        ChatReactionService,
        ChatMessageService,
        ScopeComposer,
        { provide: AbilityService, useValue: createMockAbilityService() },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(USER) } },
      ],
    });

    attendeeLookup = db.eventAttendee.findFirst;
    attendeeLookup.mockResolvedValue(null);
    controller = module.get(ChatReactionController);
  });

  it('refuses every route with EVENT_CHAT_NOT_FOUND', async () => {
    const calls: Record<string, () => Promise<unknown>> = {
      addReaction: () => firstValueFrom(controller.addReaction('event-1', 'message-1', '👍')),
      removeReaction: () => firstValueFrom(controller.removeReaction('event-1', 'message-1', '👍')),
    };
    const names = Object.getOwnPropertyNames(ChatReactionController.prototype).filter((name) => name !== 'constructor');

    expect([...names].sort()).toEqual(Object.keys(calls).sort());

    for (const name of names) {
      await expect(calls[name]()).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ code: 'EVENT_CHAT_NOT_FOUND' }),
      });
    }

    expect(attendeeLookup).toHaveBeenCalledTimes(names.length);
  });
});

/**
 * The read position route, called through the real controller and the real
 * service, for a user who is no attendee of the event: it is refused 404
 * `EVENT_CHAT_NOT_FOUND`, as the chat's own routes are (#1550).
 */
describe('ReadPositionController: a caller who is no attendee (#1550)', () => {
  let controller: ReadPositionController;
  let attendeeLookup: MockDatabaseService['eventAttendee']['findFirst'];

  beforeEach(async () => {
    const { module, db } = await createTestingModuleWithDb({
      controllers: [ReadPositionController],
      providers: [
        ReadPositionService,
        ChatStandingService,
        ScopeComposer,
        { provide: AbilityService, useValue: createMockAbilityService() },
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(USER) } },
      ],
    });

    attendeeLookup = db.eventAttendee.findFirst;
    attendeeLookup.mockResolvedValue(null);
    controller = module.get(ReadPositionController);
  });

  it('refuses every route with EVENT_CHAT_NOT_FOUND', async () => {
    const calls: Record<string, () => Promise<unknown>> = {
      setReadPosition: () => firstValueFrom(controller.setReadPosition('event-1', { sequence: 1 })),
    };
    const names = Object.getOwnPropertyNames(ReadPositionController.prototype).filter((name) => name !== 'constructor');

    expect([...names].sort()).toEqual(Object.keys(calls).sort());

    for (const name of names) {
      await expect(calls[name]()).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ code: 'EVENT_CHAT_NOT_FOUND' }),
      });
    }

    expect(attendeeLookup).toHaveBeenCalledTimes(names.length);
  });
});

/**
 * The chat mute's routes, called through the real controller and the real
 * service, for a user who is no attendee of the event: each is refused 404
 * `EVENT_CHAT_NOT_FOUND`, as the chat's own routes are (#1551).
 */
describe('OwnChatMuteController: a caller who is no attendee (#1551)', () => {
  let controller: OwnChatMuteController;
  let attendeeLookup: MockDatabaseService['eventAttendee']['findFirst'];

  beforeEach(async () => {
    const { module, db } = await createTestingModuleWithDb({
      controllers: [OwnChatMuteController],
      providers: [
        OwnChatMuteService,
        ChatStandingService,
        ScopeComposer,
        { provide: AbilityService, useValue: createMockAbilityService() },
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(USER) } },
      ],
    });

    attendeeLookup = db.eventAttendee.findFirst;
    attendeeLookup.mockResolvedValue(null);
    controller = module.get(OwnChatMuteController);
  });

  it('refuses every route with EVENT_CHAT_NOT_FOUND', async () => {
    const calls: Record<string, () => Promise<unknown>> = {
      muteChat: () => firstValueFrom(controller.muteChat('event-1')),
      unmuteChat: () => firstValueFrom(controller.unmuteChat('event-1')),
    };
    const names = Object.getOwnPropertyNames(OwnChatMuteController.prototype).filter((name) => name !== 'constructor');

    expect([...names].sort()).toEqual(Object.keys(calls).sort());

    for (const name of names) {
      await expect(calls[name]()).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ code: 'EVENT_CHAT_NOT_FOUND' }),
      });
    }

    expect(attendeeLookup).toHaveBeenCalledTimes(names.length);
  });
});
