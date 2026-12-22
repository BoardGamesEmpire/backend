import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import type { AnalyticsRecipient } from '@bge/analytics-host';
import { AnalyticsDeliveryService, AnalyticsRecipientsService } from '@bge/analytics-host';
import { PluginCategory } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import type { RunningServerPlugin } from '@bge/plugin';
import { PluginInventoryService } from '@bge/plugin';
import { DEFAULT_THROTTLER_NAME, PER_USER_THROTTLE_KEY, USER_THROTTLER_NAME } from '@bge/throttling';
import type { AnalyticsBatch } from '@boardgamesempire/plugin-contract';
import { ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AnalyticsController } from './analytics.controller';
import type { AnalyticsBatchDto } from './dto/analytics-batch.dto';

const running: RunningServerPlugin[] = ['a', 'b', 'c'].map((slug) => ({
  category: PluginCategory.AnalyticsSink,
  displayName: slug,
  slug,
}));

const recipient = (slug: string): AnalyticsRecipient => ({
  displayName: slug,
  id: `recipient-${slug}`,
  pluginId: `plugin-${slug}`,
  recipientPrivacyPolicyUrl: null,
  sink: { deliver: async () => undefined },
  slug,
});

const event = {
  id: 'event-0123456789',
  name: 'collection.game_added',
  occurredAt: '2026-01-01T10:00:00Z',
  properties: { count: 1 },
};

const dto = (recipients: string[] = ['recipient-a']): AnalyticsBatchDto => ({
  deviceId: 'device-0123456789',
  events: [event],
  recipients,
  schemaVersion: 1,
});

describe('AnalyticsController (#49)', () => {
  let controller: AnalyticsController;
  let actor: Actor | null;
  let inventory: { listRunningOnServer: jest.Mock<Promise<RunningServerPlugin[]>, [string?]> };
  let recipients: { among: jest.Mock<AnalyticsRecipient[], [readonly RunningServerPlugin[]]> };
  let delivery: { accept: jest.Mock<boolean, [AnalyticsBatch, readonly AnalyticsRecipient[]]> };

  beforeEach(async () => {
    actor = { kind: 'user', userId: 'user-1' };
    inventory = { listRunningOnServer: jest.fn().mockResolvedValue(running) };
    recipients = { among: jest.fn().mockReturnValue(running.map(({ slug }) => recipient(slug))) };
    delivery = { accept: jest.fn().mockReturnValue(true) };

    const module = await Test.createTestingModule({
      controllers: [AnalyticsController],
      providers: [
        { provide: AnalyticsDeliveryService, useValue: delivery },
        { provide: AnalyticsRecipientsService, useValue: recipients },
        { provide: AuditContextService, useValue: { getActor: () => actor } },
        { provide: PluginInventoryService, useValue: inventory },
      ],
    }).compile();

    controller = module.get(AnalyticsController);
  });

  it.each<[string, Actor]>([
    ['a user', { kind: 'user', userId: 'user-1' }],
    ['an anonymous user', { kind: 'anonymous', userId: 'user-2' }],
  ])('takes a batch from the session of %s, answering 202 with no body', async (_case, session) => {
    actor = session;

    await expect(controller.ingest(dto())).resolves.toBeUndefined();

    expect(delivery.accept).toHaveBeenCalledTimes(1);
    expect(Reflect.getMetadata('__httpCode__', AnalyticsController.prototype.ingest)).toBe(202);
  });

  it.each<[string, Actor | null]>([
    ['an API key', { apiKeyId: 'key-1', kind: 'apiKey', userId: 'user-1' }],
    ['no actor at all', null],
  ])('refuses %s, and delivers nothing', async (_case, caller) => {
    actor = caller;

    await expect(controller.ingest(dto())).rejects.toThrow(ForbiddenException);
    expect(delivery.accept).not.toHaveBeenCalled();
  });

  describe('a batch that holds the account id of whoever sent it', () => {
    const accountId = 'clh2k3j4l5m6n7o8p9q0r1s2';
    const withEvent = (overrides: Partial<typeof event> | { properties: Record<string, unknown> }) =>
      ({ ...dto(), events: [event, { ...event, ...overrides }] }) as AnalyticsBatchDto;

    const batches: [string, AnalyticsBatchDto][] = [
      ['the device id', { ...dto(), deviceId: accountId }],
      ['part of the device id', { ...dto(), deviceId: `device_${accountId}` }],
      ["an event's id", withEvent({ id: accountId })],
      ["an event's name", withEvent({ name: `collection.${accountId}` })],
      ['a property value', withEvent({ properties: { ownerId: accountId } })],
      ['a property name', withEvent({ properties: { [accountId]: true } })],
    ];

    it.each(batches)('is refused when it is %s, and nothing is delivered', async (_case, batch) => {
      actor = { kind: 'user', userId: accountId };

      const refusal = await controller.ingest(batch).then(
        () => null,
        (error: unknown) => error,
      );

      expect(refusal).toBeInstanceOf(CodedHttpException);
      expect((refusal as CodedHttpException).getStatus()).toBe(400);
      expect((refusal as CodedHttpException).getResponse()).toMatchObject({
        code: 'ANALYTICS_NAMES_SENDER',
        message: t('errors.analytics.names_sender'),
      });
      expect(JSON.stringify((refusal as CodedHttpException).getResponse())).not.toContain(accountId);
      expect(delivery.accept).not.toHaveBeenCalled();
    });

    it('is refused from an anonymous user too', async () => {
      actor = { kind: 'anonymous', userId: accountId };

      await expect(controller.ingest(batches[0][1])).rejects.toMatchObject({ code: 'ANALYTICS_NAMES_SENDER' });
      expect(delivery.accept).not.toHaveBeenCalled();
    });

    it('leaves any other id alone', async () => {
      actor = { kind: 'user', userId: accountId };

      await expect(
        controller.ingest(withEvent({ properties: { gameId: 'clh2k3j4l5m6n7o8p9q0r1s3' } })),
      ).resolves.toBeUndefined();
      expect(delivery.accept).toHaveBeenCalledTimes(1);
    });
  });

  it('delivers only to the recipients both named and running', async () => {
    await controller.ingest(dto(['recipient-c', 'recipient-a', 'recipient-gone']));

    expect(recipients.among).toHaveBeenCalledWith(running);
    expect(delivery.accept.mock.calls[0][1].map(({ slug }) => slug)).toEqual(['a', 'c']);
  });

  it('hands a sink the batch without the recipients', async () => {
    await controller.ingest(dto());

    expect(delivery.accept.mock.calls[0][0]).toStrictEqual({
      deviceId: 'device-0123456789',
      events: [event],
      schemaVersion: 1,
    });
  });

  it('answers 202 when no named recipient is running, so the app does not send the batch again', async () => {
    await expect(controller.ingest(dto(['recipient-gone']))).resolves.toBeUndefined();

    expect(delivery.accept.mock.calls[0][1]).toEqual([]);
  });

  it('answers 503 ANALYTICS_BUSY when nothing was started', async () => {
    delivery.accept.mockReturnValue(false);

    const refusal = await controller.ingest(dto()).then(
      () => null,
      (error: unknown) => error,
    );

    expect(refusal).toBeInstanceOf(CodedHttpException);
    expect((refusal as CodedHttpException).getStatus()).toBe(503);
    expect((refusal as CodedHttpException).getResponse()).toMatchObject({
      code: 'ANALYTICS_BUSY',
      message: t('errors.analytics.busy'),
    });
  });

  it('answers 202 when one of two named recipients is full, since the other took it', async () => {
    delivery.accept.mockReturnValue(true);

    await expect(controller.ingest(dto(['recipient-a', 'recipient-b']))).resolves.toBeUndefined();
    expect(delivery.accept.mock.calls[0][1]).toHaveLength(2);
  });

  it('limits batches per user and per IP over an hour', () => {
    const metadata = (key: string): unknown => Reflect.getMetadata(key, AnalyticsController.prototype.ingest);

    expect(metadata(PER_USER_THROTTLE_KEY)).toBe(true);
    expect(metadata(`THROTTLER:LIMIT${USER_THROTTLER_NAME}`)).toBe(120);
    expect(metadata(`THROTTLER:LIMIT${DEFAULT_THROTTLER_NAME}`)).toBe(1200);
    expect(metadata(`THROTTLER:TTL${USER_THROTTLER_NAME}`)).toBe(3_600_000);
  });
});
