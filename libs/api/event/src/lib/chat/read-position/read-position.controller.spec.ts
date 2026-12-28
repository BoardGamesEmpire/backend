import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import { t } from '@bge/i18n';
import { createTestingModuleWithDb } from '@bge/testing';
import { DEFAULT_THROTTLER_NAME, PER_USER_THROTTLE_KEY, USER_THROTTLER_NAME } from '@bge/throttling';
import { RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { ReadPositionController } from './read-position.controller';
import { ReadPositionService } from './read-position.service';

const USER: Actor = { kind: 'user', userId: 'user-1' };

describe('ReadPositionController (#1550)', () => {
  let controller: ReadPositionController;
  let service: jest.Mocked<Pick<ReadPositionService, 'raise'>>;

  const handler = ReadPositionController.prototype.setReadPosition;
  const metadata = (key: string): unknown => Reflect.getMetadata(key, handler);

  beforeEach(async () => {
    service = { raise: jest.fn() };

    const { module } = await createTestingModuleWithDb({
      controllers: [ReadPositionController],
      providers: [
        { provide: ReadPositionService, useValue: service },
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(USER) } },
      ],
    });

    controller = module.get(ReadPositionController);
  });

  afterEach(() => jest.clearAllMocks());

  it("serves PUT on the event chat's read position, answering 200", () => {
    expect(Reflect.getMetadata(PATH_METADATA, ReadPositionController)).toBe('events/:eventId/chat/read-position');
    expect(metadata(PATH_METADATA)).toBe('/');
    expect(metadata(METHOD_METADATA)).toBe(RequestMethod.PUT);
    expect(metadata(HTTP_CODE_METADATA)).toBeUndefined();
  });

  // A client marks as read as messages arrive, so the limit is per user, with
  // room for a household behind one address.
  it('limits the route to 60 a minute per user and 600 per address', () => {
    expect(metadata(PER_USER_THROTTLE_KEY)).toBe(true);
    expect(metadata(`THROTTLER:LIMIT${USER_THROTTLER_NAME}`)).toBe(60);
    expect(metadata(`THROTTLER:LIMIT${DEFAULT_THROTTLER_NAME}`)).toBe(600);
    expect(metadata(`THROTTLER:TTL${USER_THROTTLER_NAME}`)).toBe(60_000);
    expect(metadata(`THROTTLER:TTL${DEFAULT_THROTTLER_NAME}`)).toBe(60_000);
  });

  it("passes the caller's actor, the event and the number, and answers the standing with its text", async () => {
    const chat = { lastReadSequence: 7, unreadCount: 2, chatMutedAt: null };
    service.raise.mockResolvedValue(chat);

    const result = await firstValueFrom(controller.setReadPosition('event-1', { sequence: 7 }));

    expect(service.raise).toHaveBeenCalledWith(USER, 'event-1', 7);
    expect(result).toEqual({ message: t('success.event_chat.read_position_set'), chat });
  });
});
