import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import { t } from '@bge/i18n';
import { RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { CHAT_REACTION_PATH } from '../constants';
import type { ChatMessageDto } from '../dto/chat-message.dto';
import { ChatReactionController } from './chat-reaction.controller';
import { ChatReactionService } from './chat-reaction.service';

const USER: Actor = { kind: 'user', userId: 'user-1' };

const CHAT_MESSAGE = { id: 'message-1', eventId: 'event-1' } as ChatMessageDto;

describe('ChatReactionController (#1548)', () => {
  let controller: ChatReactionController;
  let service: { add: jest.Mock; remove: jest.Mock };
  let getActor: jest.Mock;

  beforeEach(async () => {
    service = {
      add: jest.fn().mockResolvedValue(CHAT_MESSAGE),
      remove: jest.fn().mockResolvedValue(CHAT_MESSAGE),
    };
    getActor = jest.fn().mockReturnValue(USER);

    const module = await Test.createTestingModule({
      controllers: [ChatReactionController],
      providers: [
        { provide: ChatReactionService, useValue: service },
        { provide: AuditContextService, useValue: { getActor } },
      ],
    }).compile();

    controller = module.get(ChatReactionController);
  });

  it('serves a reaction under its message', () => {
    expect(Reflect.getMetadata(PATH_METADATA, ChatReactionController)).toBe(
      'events/:eventId/chat/messages/:messageId/reactions',
    );
  });

  // The api keeps the last segment of the path it lists out of its logs and
  // traces, so the constant it lists has to be the route served (#1548).
  it.each(['addReaction', 'removeReaction'] as const)('serves %s at CHAT_REACTION_PATH', (name) => {
    const under = Reflect.getMetadata(PATH_METADATA, ChatReactionController) as string;
    const handler = Reflect.getMetadata(PATH_METADATA, ChatReactionController.prototype[name]) as string;

    expect(`/api/${under}/${handler}`).toBe(CHAT_REACTION_PATH);
  });

  // Each answers 200: neither sets a status of its own, and a PUT and a DELETE default to it.
  it.each([
    ['addReaction', RequestMethod.PUT],
    ['removeReaction', RequestMethod.DELETE],
  ] as const)('names the emoji in the path of %s', (name, method) => {
    const handler = ChatReactionController.prototype[name];

    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(':emoji');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(method);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBeUndefined();
  });

  it.each([
    ['addReaction', 'add', 'success.event_chat.reaction_added'],
    ['removeReaction', 'remove', 'success.event_chat.reaction_removed'],
  ] as const)(
    "%s passes the caller's actor, the event, the message and the emoji, and answers the message",
    async (route, method, key) => {
      const result = await firstValueFrom(controller[route]('event-1', 'message-1', '👍'));

      expect(service[method]).toHaveBeenCalledWith(USER, 'event-1', 'message-1', '👍');
      expect(result).toEqual({ message: t(key), chatMessage: CHAT_MESSAGE });
    },
  );
});
