import { t } from '@bge/i18n';
import { liveTopicInvalid, liveTopicLimitReached, liveTopicNotFound } from './live-refusals';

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
});
