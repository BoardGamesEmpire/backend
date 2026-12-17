import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import { t } from '@bge/i18n';
import { createTestingModuleWithDb } from '@bge/testing';
import { RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { ChatMuteController } from './chat-mute.controller';
import { ChatMuteService } from './chat-mute.service';
import type { ChatMuteDto } from './dto/chat-mute.dto';

const HOST: Actor = { kind: 'user', userId: 'host-1' };

const MUTE: ChatMuteDto = {
  attendeeId: 'attendee-2',
  mutedAt: new Date('2026-12-17T12:00:00.000Z'),
  mutedUntil: null,
  user: { id: 'user-2', username: 'una', displayName: 'Una', avatarUrl: null },
};

/** The routes' own methods, which the metadata specs and the enumeration read. */
const routeNames = (): string[] =>
  Object.getOwnPropertyNames(ChatMuteController.prototype).filter(
    (name) =>
      name !== 'constructor' &&
      typeof Object.getOwnPropertyDescriptor(ChatMuteController.prototype, name)?.value === 'function',
  );

describe('ChatMuteController (#1552)', () => {
  let controller: ChatMuteController;
  let service: jest.Mocked<Pick<ChatMuteService, 'list' | 'mute' | 'unmute'>>;
  let auditContext: jest.Mocked<Pick<AuditContextService, 'getActor'>>;

  beforeEach(async () => {
    service = { list: jest.fn(), mute: jest.fn(), unmute: jest.fn() };
    auditContext = { getActor: jest.fn().mockReturnValue(HOST) };

    const { module } = await createTestingModuleWithDb({
      controllers: [ChatMuteController],
      providers: [
        { provide: ChatMuteService, useValue: service },
        { provide: AuditContextService, useValue: auditContext },
      ],
    });

    controller = module.get(ChatMuteController);
  });

  afterEach(() => jest.clearAllMocks());

  describe('the routes', () => {
    const route = (name: keyof ChatMuteController) => {
      const handler = ChatMuteController.prototype[name];

      return {
        method: Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod,
        path: Reflect.getMetadata(PATH_METADATA, handler) as string,
      };
    };

    it('serves the host mutes under the event chat', () => {
      expect(Reflect.getMetadata(PATH_METADATA, ChatMuteController)).toBe('events/:eventId/chat/mutes');
    });

    it('names a route for the list, setting a host mute and lifting it', () => {
      expect(route('getMutes')).toEqual({ method: RequestMethod.GET, path: '/' });
      expect(route('muteAttendee')).toEqual({ method: RequestMethod.PUT, path: ':attendeeId' });
      expect(route('unmuteAttendee')).toEqual({ method: RequestMethod.DELETE, path: ':attendeeId' });
    });

    // Each answers 200: a host mute set again, or over one that has ended, is no more a
    // creation than the first, and Nest answers a PUT and a DELETE 200 unless told.
    it('sets no status of its own on any route', () => {
      expect(routeNames()).toHaveLength(3);

      for (const name of routeNames()) {
        const handler: unknown = Object.getOwnPropertyDescriptor(ChatMuteController.prototype, name)?.value;

        expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler as object)).toBeUndefined();
      }
    });
  });

  describe('getMutes', () => {
    it("passes the caller's actor and the event, and answers the host mutes", async () => {
      service.list.mockResolvedValue([MUTE]);

      await expect(firstValueFrom(controller.getMutes('event-1'))).resolves.toEqual({ mutes: [MUTE] });
      expect(service.list).toHaveBeenCalledWith(HOST, 'event-1');
    });

    it('answers an empty list as one', async () => {
      service.list.mockResolvedValue([]);

      await expect(firstValueFrom(controller.getMutes('event-1'))).resolves.toEqual({ mutes: [] });
    });
  });

  describe('muteAttendee', () => {
    it('passes the actor, the event, the attendee and the body, and answers a sentence and the host mute', async () => {
      service.mute.mockResolvedValue(MUTE);
      const dto = { until: '2026-12-18T12:00:00Z' };

      const result = await firstValueFrom(controller.muteAttendee('event-1', 'attendee-2', dto));

      expect(service.mute).toHaveBeenCalledWith(HOST, 'event-1', 'attendee-2', dto);
      expect(result).toEqual({ message: t('success.event_chat.muted'), mute: MUTE });
    });
  });

  describe('unmuteAttendee', () => {
    it('passes the actor, the event and the attendee, and answers a sentence', async () => {
      service.unmute.mockResolvedValue(undefined);

      const result = await firstValueFrom(controller.unmuteAttendee('event-1', 'attendee-2'));

      expect(service.unmute).toHaveBeenCalledWith(HOST, 'event-1', 'attendee-2');
      expect(result).toEqual({ message: t('success.event_chat.unmuted') });
    });
  });

  it("reads the actor from the request's audit context on each call, never once", async () => {
    const actors: Actor[] = [HOST, { ...HOST, userId: 'host-2' }, { ...HOST, userId: 'host-3' }];
    service.list.mockResolvedValue([]);
    service.mute.mockResolvedValue(MUTE);
    service.unmute.mockResolvedValue(undefined);
    auditContext.getActor.mockReturnValueOnce(actors[0]).mockReturnValueOnce(actors[1]).mockReturnValueOnce(actors[2]);

    await firstValueFrom(controller.getMutes('event-1'));
    await firstValueFrom(controller.muteAttendee('event-1', 'attendee-2', {}));
    await firstValueFrom(controller.unmuteAttendee('event-1', 'attendee-2'));

    expect(service.list.mock.calls[0][0]).toBe(actors[0]);
    expect(service.mute.mock.calls[0][0]).toBe(actors[1]);
    expect(service.unmute.mock.calls[0][0]).toBe(actors[2]);
  });

  it('answers a refusal as the service gave it', async () => {
    const refusal = new Error('refused');
    service.mute.mockRejectedValue(refusal);

    await expect(firstValueFrom(controller.muteAttendee('event-1', 'attendee-2', {}))).rejects.toBe(refusal);
  });
});
