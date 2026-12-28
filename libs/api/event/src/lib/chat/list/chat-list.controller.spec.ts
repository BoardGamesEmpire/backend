import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import { ResourceType } from '@bge/database';
import { ListScopeNotComposedError } from '@bge/shared';
import { createTestingModuleWithDb } from '@bge/testing';
import { RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ClsServiceManager } from 'nestjs-cls';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { ChatListController } from './chat-list.controller';
import { ChatListService } from './chat-list.service';
import type { EventChatDto } from './event-chat.dto';
import { ListEventChatsQueryDto } from './list-event-chats.query.dto';

const USER: Actor = { kind: 'user', userId: 'user-1' };

const ENTRY: EventChatDto = {
  event: { id: 'event-1', title: 'Game night', image: null, cancelledAt: null, archivedAt: null },
  lastMessageAt: new Date('2026-12-24T12:00:00.000Z'),
  chat: { lastReadSequence: 4, unreadCount: 2, chatMutedAt: null },
};

/** A query as the validation pipe hands it over, with the page contract's getters. */
const query = (values: Partial<ListEventChatsQueryDto> = {}): ListEventChatsQueryDto =>
  Object.assign(new ListEventChatsQueryDto(), values);

describe('ChatListController (#1874)', () => {
  let controller: ChatListController;
  let service: jest.Mocked<Pick<ChatListService, 'list'>>;

  const handler = ChatListController.prototype.listEventChats;
  const metadata = (key: string): unknown => Reflect.getMetadata(key, handler);

  beforeEach(async () => {
    service = { list: jest.fn() };

    const { module } = await createTestingModuleWithDb({
      controllers: [ChatListController],
      providers: [
        { provide: ChatListService, useValue: service },
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(USER) } },
      ],
    });

    controller = module.get(ChatListController);
  });

  afterEach(() => jest.clearAllMocks());

  it('serves GET /event-chats, answering 200', () => {
    expect(Reflect.getMetadata(PATH_METADATA, ChatListController)).toBe('event-chats');
    expect(metadata(PATH_METADATA)).toBe('/');
    expect(metadata(METHOD_METADATA)).toBe(RequestMethod.GET);
    expect(metadata(HTTP_CODE_METADATA)).toBeUndefined();
  });

  it("passes the caller's actor and the query, and answers the page under `chats`", async () => {
    service.list.mockResolvedValue({ rows: [ENTRY], total: 3 });
    const asked = query({ includeArchived: true, limit: 2, page: 2 });

    const result = await firstValueFrom(controller.listEventChats(asked));

    expect(service.list).toHaveBeenCalledWith(USER, asked);
    expect(result).toEqual({
      chats: [ENTRY],
      pagination: { hasMore: false, limit: 2, page: 2, total: 3, totalPages: 2 },
    });
  });

  // The service composes the `Event` scope its attendee read is narrowed by;
  // the controller is where the guard checks for it.
  it('builds its page under the Event scope guard', async () => {
    service.list.mockResolvedValue({ rows: [ENTRY], total: 1 });

    const page = ClsServiceManager.getClsService().runWith({}, () =>
      firstValueFrom(controller.listEventChats(query())),
    );

    await expect(page).rejects.toThrow(ListScopeNotComposedError);
    await expect(page).rejects.toThrow(`intrinsic scope for '${ResourceType.Event}'`);
  });

  it('lets the service refuse before it asks about the scope', async () => {
    const refusal = new Error('refused');
    service.list.mockRejectedValue(refusal);

    const page = ClsServiceManager.getClsService().runWith({}, () =>
      firstValueFrom(controller.listEventChats(query())),
    );

    await expect(page).rejects.toBe(refusal);
  });
});
