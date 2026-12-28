import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import { t } from '@bge/i18n';
import { createTestingModuleWithDb } from '@bge/testing';
import { RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { OwnChatMuteController } from './own-chat-mute.controller';
import { OwnChatMuteService } from './own-chat-mute.service';

const USER: Actor = { kind: 'user', userId: 'user-1' };

describe('OwnChatMuteController (#1551)', () => {
  let controller: OwnChatMuteController;
  let service: jest.Mocked<Pick<OwnChatMuteService, 'mute' | 'unmute'>>;

  beforeEach(async () => {
    service = { mute: jest.fn(), unmute: jest.fn() };

    const { module } = await createTestingModuleWithDb({
      controllers: [OwnChatMuteController],
      providers: [
        { provide: OwnChatMuteService, useValue: service },
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(USER) } },
      ],
    });

    controller = module.get(OwnChatMuteController);
  });

  afterEach(() => jest.clearAllMocks());

  // `/chat/mutes` is the host mute's.
  it("serves PUT and DELETE on the event chat's chat mute, each answering 200", () => {
    expect(Reflect.getMetadata(PATH_METADATA, OwnChatMuteController)).toBe('events/:eventId/chat/chat-mute');

    for (const [name, method] of [
      ['muteChat', RequestMethod.PUT],
      ['unmuteChat', RequestMethod.DELETE],
    ] as const) {
      const handler = OwnChatMuteController.prototype[name];

      expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('/');
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(method);
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBeUndefined();
    }
  });

  it("passes the caller's actor and the event to the mute, and answers the standing with its text", async () => {
    const chat = { lastReadSequence: 7, unreadCount: 2, chatMutedAt: new Date('2026-12-24T10:00:00.000Z') };
    service.mute.mockResolvedValue(chat);

    const result = await firstValueFrom(controller.muteChat('event-1'));

    expect(service.mute).toHaveBeenCalledWith(USER, 'event-1');
    expect(result).toEqual({ message: t('success.event_chat.chat_muted'), chat });
  });

  it("passes the caller's actor and the event to the unmute, and answers the standing with its text", async () => {
    const chat = { lastReadSequence: 7, unreadCount: 2, chatMutedAt: null };
    service.unmute.mockResolvedValue(chat);

    const result = await firstValueFrom(controller.unmuteChat('event-1'));

    expect(service.unmute).toHaveBeenCalledWith(USER, 'event-1');
    expect(result).toEqual({ message: t('success.event_chat.chat_unmuted'), chat });
  });
});
