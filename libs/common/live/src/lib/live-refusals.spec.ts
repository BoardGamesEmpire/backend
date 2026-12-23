import { CodedHttpException, I18N_CATALOG_DIR, t } from '@bge/i18n';
import { ForbiddenException, HttpException, InternalServerErrorException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isRefusal,
  LIVE_SIGNAL_INVALID,
  LIVE_TOPIC_INVALID,
  LIVE_TOPIC_LIMIT_REACHED,
  LIVE_TOPIC_NOT_FOLLOWED,
  LIVE_TOPIC_NOT_FOUND,
  LIVE_TOPIC_UNAVAILABLE,
  liveSignalInvalid,
  liveTopicInvalid,
  liveTopicLimitReached,
  liveTopicNotFollowed,
  liveTopicNotFound,
  liveTopicUnavailable,
} from './live-refusals';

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

  it('a signal the live topic does not take is 400 LIVE_SIGNAL_INVALID (#1549)', () => {
    const refusal = liveSignalInvalid();

    expect(refusal.getStatus()).toBe(400);
    expect(refusal.getResponse()).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      code: 'LIVE_SIGNAL_INVALID',
      message: t('errors.live_topic.signal_invalid'),
    });
  });

  it('a signal to a live topic the socket does not follow is 409 LIVE_TOPIC_NOT_FOLLOWED (#1549)', () => {
    const refusal = liveTopicNotFollowed();

    expect(refusal.getStatus()).toBe(409);
    expect(refusal.getResponse()).toEqual({
      statusCode: 409,
      error: 'Conflict',
      code: 'LIVE_TOPIC_NOT_FOLLOWED',
      message: t('errors.live_topic.not_followed'),
    });
  });

  // `t()` only names a catalog key, so the copy is read from the shipped catalog itself.
  it('says what to do about a signal that is refused (#1549)', () => {
    const catalog = JSON.parse(readFileSync(join(I18N_CATALOG_DIR, 'en', 'errors.json'), 'utf8')) as {
      live_topic: { not_followed: string; signal_invalid: string };
    };

    expect(catalog.live_topic.signal_invalid).toBe("This live topic doesn't take that signal.");
    expect(catalog.live_topic.not_followed).toBe('Follow this live topic before you send a signal to it.');
  });

  // A caller that needs only the code reads the constant, rather than building an exception to read it from (#1534).
  it('exports each stable code as the refusal carries it (#1534)', () => {
    expect([
      liveTopicNotFound().code,
      liveTopicInvalid().code,
      liveTopicLimitReached(1).code,
      liveTopicUnavailable().code,
      liveSignalInvalid().code,
      liveTopicNotFollowed().code,
    ]).toEqual([
      LIVE_TOPIC_NOT_FOUND,
      LIVE_TOPIC_INVALID,
      LIVE_TOPIC_LIMIT_REACHED,
      LIVE_TOPIC_UNAVAILABLE,
      LIVE_SIGNAL_INVALID,
      LIVE_TOPIC_NOT_FOLLOWED,
    ]);
  });
});

/**
 * A refusal says the subscriber may not follow the live topic; anything else
 * says the check couldn't decide, which is logged and answered as unavailable
 * (#1534).
 */
describe('isRefusal (#1534)', () => {
  it.each<[string, unknown]>([
    ['a live topic refusal', liveTopicNotFound()],
    ["a live topic type's own coded refusal", new CodedHttpException(403, 'NOTE_LOCKED', t('common.forbidden.action'))],
    ['a plain HTTP exception below 500', new ForbiddenException()],
  ])('counts %s as a refusal (#1534)', (_kind, error) => {
    expect(isRefusal(error)).toBe(true);
  });

  it.each<[string, unknown]>([
    ['a 503 refusal of its own', liveTopicUnavailable()],
    ['a 500 HTTP exception', new InternalServerErrorException()],
    ['an HTTP exception at 500 exactly', new HttpException('failed', 500)],
    ['a plain error', new Error('boom')],
    ['a thrown non-error', 'boom'],
    ['nothing', undefined],
  ])('counts %s as a check that could not decide (#1534)', (_kind, error) => {
    expect(isRefusal(error)).toBe(false);
  });
});
