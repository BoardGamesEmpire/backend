import { I18N_CATALOG_DIR, t } from '@bge/i18n';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { liveTopicInvalid, liveTopicLimitReached, liveTopicNotFound, liveTopicUnavailable } from './live-refusals';

describe('the refusals of the live namespace (#1533)', () => {
  it('a live topic that cannot be found or read is 404 LIVE_TOPIC_NOT_FOUND (#1533)', () => {
    const refusal = liveTopicNotFound();

    expect(refusal.getStatus()).toBe(404);
    expect(refusal.getResponse()).toEqual({
      statusCode: 404,
      error: 'Not Found',
      code: 'LIVE_TOPIC_NOT_FOUND',
      message: t('errors.live_topic.not_found'),
    });
  });

  it('a live topic the server does not offer is 400 LIVE_TOPIC_INVALID (#1533)', () => {
    const refusal = liveTopicInvalid();

    expect(refusal.getStatus()).toBe(400);
    expect(refusal.getResponse()).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      code: 'LIVE_TOPIC_INVALID',
      message: t('errors.live_topic.invalid'),
    });
  });

  it('a live topic past the cap is 409 LIVE_TOPIC_LIMIT_REACHED and names the max (#1533)', () => {
    const refusal = liveTopicLimitReached(200);

    expect(refusal.getStatus()).toBe(409);
    expect(refusal.getResponse()).toEqual({
      statusCode: 409,
      error: 'Conflict',
      code: 'LIVE_TOPIC_LIMIT_REACHED',
      message: t('errors.live_topic.limit_reached', { max: 200 }),
      max: 200,
    });
  });

  it('a live topic that could not be re-checked is 503 LIVE_TOPIC_UNAVAILABLE (#1534)', () => {
    const refusal = liveTopicUnavailable();

    expect(refusal.getStatus()).toBe(503);
    expect(refusal.getResponse()).toEqual({
      statusCode: 503,
      error: 'Service Unavailable',
      code: 'LIVE_TOPIC_UNAVAILABLE',
      message: t('errors.live_topic.unavailable'),
    });

    // `t()` only names a catalog key, so the copy is read from the shipped catalog itself.
    const catalog = JSON.parse(readFileSync(join(I18N_CATALOG_DIR, 'en', 'errors.json'), 'utf8')) as {
      live_topic: { unavailable: string };
    };

    expect(catalog.live_topic.unavailable).toBe(
      "This live topic can't be checked right now. Try following it again in a moment.",
    );
  });
});
