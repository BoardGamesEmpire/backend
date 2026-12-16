/* eslint-disable bge/no-uncoded-exception-body -- these cases hand the renderer a coded body no producer may build, to pin that it completes any body into the envelope (#1260) */
import type { AuditContextService } from '@bge/actor-context';
import { databaseUnreachable } from '@bge/database/testing';
import { SearchStartDto } from '@bge/game-search';
import type { I18nTranslations } from '@bge/i18n';
import { CodedHttpException, FALLBACK_LOCALE, I18N_CATALOG_DIR, i18nValidationMessage, t } from '@bge/i18n';
import { WsErrorEvents } from '@bge/shared';
import {
  ArgumentsHost,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Logger,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { WsException } from '@nestjs/websockets';
import { IsString, IsUUID } from 'class-validator';
import { I18nModule, I18nService, I18nValidationException, I18nValidationPipe } from 'nestjs-i18n';
import { WsErrorFilter } from './ws-error.filter';

class MarkedDto {
  @IsString({ message: i18nValidationMessage('validation.isString') })
  query!: string;
}

/** A frame whose validator names no key, so its message is already copy. */
class BareDto {
  @IsUUID()
  correlationId!: string;
}

describe('WsErrorFilter', () => {
  let filter: WsErrorFilter;
  let i18n: I18nService<I18nTranslations>;
  let locale: string;
  const auditContext = { getLocale: () => locale } as unknown as AuditContextService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        I18nModule.forRoot({
          fallbackLanguage: FALLBACK_LOCALE,
          loaderOptions: { path: I18N_CATALOG_DIR, watch: false },
        }),
      ],
    }).compile();

    i18n = moduleRef.get(I18nService);
    filter = new WsErrorFilter(i18n, auditContext);
  });

  beforeEach(() => {
    locale = FALLBACK_LOCALE;
  });

  describe('translation', () => {
    afterEach(() => jest.restoreAllMocks());

    it("sends an I18nValidationPipe failure's own messages, translated in the frame's locale, rather than its status text", async () => {
      locale = 'fr';
      const translate = jest.spyOn(i18n, 'translate');
      const payload = { correlationId: 'corr-1', query: 42 };
      const { client, host } = hostFor('search:start', payload);

      await filter.catch(await failureOf(new I18nValidationPipe(), MarkedDto, payload), host);

      expect(translate).toHaveBeenCalledWith('validation.isString', expect.objectContaining({ lang: 'fr' }));
      expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
        statusCode: 400,
        error: 'Bad Request',
        message: ['query must be a string'],
        pattern: 'search:start',
        correlationId: 'corr-1',
      });
    });

    it("translates a marker body in the frame's locale", async () => {
      locale = 'fr';
      const translate = jest.spyOn(i18n, 'translate');
      const { client, host } = hostFor('search:start', { correlationId: 'corr-1' });

      await filter.catch(new ForbiddenException(t('common.forbidden.action')), host);

      expect(translate).toHaveBeenCalledWith('common.forbidden.action', expect.objectContaining({ lang: 'fr' }));
      expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
        statusCode: 403,
        error: 'Forbidden',
        message: 'You do not have permission to perform this action.',
        pattern: 'search:start',
        correlationId: 'corr-1',
      });
    });

    // A quota refusal over WebSocket renders its resource's own sentence, and
    // its fields survive the filter (#1114).
    it("keeps a structured body's fields and names its status's reason phrase, as the HTTP body does (#1260)", async () => {
      const { client, host } = hostFor('search:start', { correlationId: 'corr-1' });
      const exceeded = new HttpException(
        {
          statusCode: 402,
          error: 'Quota Exceeded',
          message: t('errors.quota.exceeded.storage_bytes'),
          code: 'QUOTA_EXCEEDED',
          resource: 'storage_bytes',
          scope: 'User',
          limit: 5,
          currentUsage: 5,
          attemptedAmount: 1,
        },
        402,
      );

      await filter.catch(exceeded, host);

      expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
        statusCode: 402,
        error: 'Payment Required',
        message: 'The storage limit has been reached.',
        code: 'QUOTA_EXCEEDED',
        resource: 'storage_bytes',
        scope: 'User',
        limit: 5,
        currentUsage: 5,
        attemptedAmount: 1,
        pattern: 'search:start',
        correlationId: 'corr-1',
      });
    });

    /** Makes every translation throw, as a template string-format rejects does. */
    const failTranslation = (error = new Error('cannot switch from implicit to explicit numbering')) =>
      jest.spyOn(i18n, 'translate').mockImplementation(() => {
        throw error;
      });

    it("still answers, with the exception's status, when its copy cannot be translated, and logs why", async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const malformed = new Error('cannot switch from implicit to explicit numbering');
      failTranslation(malformed);
      const { client, host } = hostFor('search:start', { correlationId: 'corr-1' });

      await filter.catch(new UnauthorizedException(t('errors.auth.session_invalid')), host);

      // The marker's key, as WsTranslator answers the same failure.
      expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.AuthError, {
        statusCode: 401,
        error: 'Unauthorized',
        message: 'errors.auth.session_invalid',
        pattern: 'search:start',
        correlationId: 'corr-1',
      });
      expect(client.disconnect).toHaveBeenCalledWith();
      expect(logged).toHaveBeenCalledWith(
        `Could not render 'errors.auth.session_invalid' in 'en': ${malformed.message}`,
        malformed.stack,
      );
    });

    it('sends the key of a marker that is the whole body, and none of its args, when its copy cannot be translated', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      failTranslation();
      const { client, host } = hostFor('search:start', { correlationId: 'corr-1' });

      await filter.catch(new ForbiddenException(t('errors.game.not_found', { id: 'game-1' })), host);

      expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
        statusCode: 403,
        error: 'Forbidden',
        message: 'errors.game.not_found',
        pattern: 'search:start',
        correlationId: 'corr-1',
      });
    });

    it("sends the key of a marker that is the body's message, and none of its args, beside the body's fields, when its copy cannot be translated", async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      failTranslation();
      const { client, host } = hostFor('search:start', { correlationId: 'corr-1' });
      // A key that keeps its args, so dropping them is observable: `eventId`
      // arrives only as the body's own field, and `nominationId` not at all (#1114).
      const missing = new HttpException(
        {
          statusCode: 404,
          error: 'Nomination Missing',
          message: t('errors.nomination.not_found', { nominationId: 'nomination-1', eventId: 'event-1' }),
          eventId: 'event-1',
        },
        404,
      );

      await filter.catch(missing, host);

      expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
        statusCode: 404,
        error: 'Not Found',
        message: 'errors.nomination.not_found',
        eventId: 'event-1',
        pattern: 'search:start',
        correlationId: 'corr-1',
      });
    });

    // An exception's own message can name a marker's key and args, and some
    // args carry request input, so it never stands in for the copy (#1260).
    it("sends the status's reason phrase, never the exception's own message, when its copy cannot be translated, and logs why", async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const malformed = new Error('cannot switch from implicit to explicit numbering');
      failTranslation(malformed);
      const payload = { correlationId: 'corr-1', query: 42 };
      const { client, host } = hostFor('search:start', payload);
      const failure = await failureOf(new I18nValidationPipe(), MarkedDto, payload);
      failure.message = 'errors.game.not_found {"id":"request-input"}';

      await filter.catch(failure, host);

      expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
        statusCode: 400,
        error: 'Bad Request',
        message: 'Bad Request',
        pattern: 'search:start',
        correlationId: 'corr-1',
      });
      expect(logged).toHaveBeenCalledWith(
        `Could not translate the 400 on search:start: ${malformed.message}`,
        malformed.stack,
      );
    });

    it('takes the status and the frame from the exception and the frame, not from body fields of the same name', async () => {
      const { client, host } = hostFor('search:start', { query: 'Gloomhaven' });
      const body = { statusCode: 999, message: 'refused', pattern: 'elsewhere', correlationId: 'not-this-frame' };

      await filter.catch(new HttpException(body, 409), host);

      expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
        statusCode: 409,
        error: 'Conflict',
        message: 'refused',
        pattern: 'search:start',
      });
    });
  });

  it('sends a validation failure to the socket on `exception`, shaped like the HTTP error body', async () => {
    const payload = { correlationId: 'not-a-uuid', query: 'Gloomhaven' };
    const { client, host } = hostFor('search:start', payload);

    await filter.catch(await validationFailure(payload), host);

    expect(client.emit).toHaveBeenCalledTimes(1);
    expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
      statusCode: 400,
      error: 'Bad Request',
      message: ['correlationId must be a UUID'],
      pattern: 'search:start',
      correlationId: 'not-a-uuid',
    });
  });

  // What a plain `ValidationPipe` throws, as a handler throwing
  // `BadRequestException([…])` would: a message list that is already copy.
  it("sends a plain validation failure's messages as they are", async () => {
    const payload = { correlationId: 'not-a-uuid' };
    const { client, host } = hostFor('search:cancel', payload);

    await filter.catch(await failureOf(new ValidationPipe(), BareDto, payload), host);

    expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
      statusCode: 400,
      error: 'Bad Request',
      message: ['correlationId must be a UUID'],
      pattern: 'search:cancel',
      correlationId: 'not-a-uuid',
    });
  });

  it('keeps the status of any HTTP exception, including one whose body is a plain string', async () => {
    const { client, host } = hostFor('search:start', { correlationId: 'corr-1' });

    await filter.catch(new HttpException('Text a library wrote', 503), host);

    expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
      statusCode: 503,
      error: 'Service Unavailable',
      message: 'Text a library wrote',
      pattern: 'search:start',
      correlationId: 'corr-1',
    });
  });

  // What `WsThrottlerGuard` throws for a frame over its limit.
  it("answers a rate limit's coded 429 with the catalog's copy and its code, and keeps the socket open (#527)", async () => {
    const { client, host } = hostFor('search:start', { correlationId: 'corr-1' });

    await filter.catch(new CodedHttpException(429, 'RATE_LIMITED', t('errors.request.rate_limited')), host);

    expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Too many requests in a short time. Wait a moment, then try again',
      code: 'RATE_LIMITED',
      pattern: 'search:start',
      correlationId: 'corr-1',
    });
    expect(client.disconnect).not.toHaveBeenCalled();
  });

  it.each([
    ['carries none', { query: 'Gloomhaven' }],
    ['carries a non-string one', { correlationId: 42 }],
    ['is not an object', 'search for Gloomhaven'],
  ])('echoes no correlationId when the frame %s', async (_, payload) => {
    const { client, host } = hostFor('search:start', payload);

    await filter.catch(new ConflictException('refused'), host);

    const [, sent] = client.emit.mock.calls[0];
    expect(sent).not.toHaveProperty('correlationId');
  });

  it('ends the connection for any HTTP 401: `auth:error`, then a disconnect', async () => {
    const { client, host } = hostFor('search:start', { correlationId: 'corr-1' });

    await filter.catch(new UnauthorizedException('Session revoked'), host);

    expect(client.emit).toHaveBeenCalledTimes(1);
    expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.AuthError, {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Session revoked',
      pattern: 'search:start',
      correlationId: 'corr-1',
    });
    expect(client.disconnect).toHaveBeenCalledWith();
  });

  it("tells a frame whose session has ended in the session guard's copy, before it disconnects", async () => {
    const { client, host } = hostFor('search:start', { correlationId: 'corr-1' });

    await filter.catch(new UnauthorizedException(t('errors.auth.session_invalid')), host);

    expect(client.emit).toHaveBeenCalledTimes(1);
    expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.AuthError, {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Session expired or invalid',
      pattern: 'search:start',
      correlationId: 'corr-1',
    });
    expect(client.disconnect).toHaveBeenCalledWith();
    expect(client.emit.mock.invocationCallOrder[0]).toBeLessThan(client.disconnect.mock.invocationCallOrder[0]);
  });

  describe('anything else', () => {
    afterEach(() => jest.restoreAllMocks());

    it.each([
      ['an unexpected error', new Error('connect ECONNREFUSED postgres://bge:secret@db:5432')],
      ['a WsException', new WsException('meaningful only to its thrower')],
      // better-auth's AuthGuard throws this one. No gateway runs that guard.
      ['a WsException naming a refusal', new WsException('UNAUTHORIZED')],
    ])('answers %s with a generic 500 in catalog copy, and logs it (#527)', async (_, exception) => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const { client, host } = hostFor('search:start', { correlationId: 'corr-1', query: 'Gloomhaven' });

      await filter.catch(exception, host);

      expect(client.emit).toHaveBeenCalledTimes(1);
      expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
        statusCode: 500,
        error: 'Internal Server Error',
        message:
          "Something went wrong on the server, so your request wasn't completed. Try again, and if it keeps happening, tell the server's admin",
        pattern: 'search:start',
        correlationId: 'corr-1',
      });
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalledWith(
        `Unhandled exception on search:start: socketId=socket-1: ${exception.message}`,
        exception.stack,
      );
    });

    it('answers a database outage on a frame 503 DATABASE_UNAVAILABLE in the frame locale, and keeps the socket open (#1172)', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const translate = jest.spyOn(i18n, 'translate');
      const outage = databaseUnreachable();
      const { client, host } = hostFor('search:start', { correlationId: 'corr-1' });

      await filter.catch(outage, host);

      expect(translate).toHaveBeenCalledWith('errors.database.unavailable', expect.objectContaining({ lang: 'en' }));
      expect(client.emit).toHaveBeenCalledTimes(1);
      expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, {
        statusCode: 503,
        error: 'Service Unavailable',
        message:
          "The server can't reach its database right now, so your request wasn't completed. Try again in a little while.",
        code: 'DATABASE_UNAVAILABLE',
        pattern: 'search:start',
        correlationId: 'corr-1',
      });
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('search:start'), outage.stack);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('code=P1001'), outage.stack);
    });

    // The predicate reads an error's `cause`, so an HTTP exception carrying a
    // driver error must keep its own answer, as it does over HTTP (#1172).
    it('keeps the status of an HTTP exception whose cause is a database outage (#1172)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const { client, host } = hostFor('search:start', { correlationId: 'corr-1' });

      await filter.catch(new ConflictException('refused', { cause: { code: '57P01' } }), host);

      expect(client.emit).toHaveBeenCalledWith(WsErrorEvents.Exception, expect.objectContaining({ statusCode: 409 }));
    });

    it("renders the 500's copy in the frame's locale (#527)", async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      locale = 'fr';
      const translate = jest.spyOn(i18n, 'translate');
      const { host } = hostFor('search:start', { correlationId: 'corr-1' });

      await filter.catch(new Error('x'), host);

      expect(translate).toHaveBeenCalledWith('errors.request.failed', expect.objectContaining({ lang: 'fr' }));
    });
  });
});

/**
 * The exception host for one frame: the socket it came from, the pattern it
 * was sent on, and its raw payload.
 */
function hostFor(pattern: string, data: unknown) {
  const client = {
    id: 'socket-1',
    rooms: new Set(['socket-1']),
    emit: jest.fn(),
    leave: jest.fn(),
    disconnect: jest.fn(),
  };
  const host = {
    switchToWs: () => ({ getClient: () => client, getPattern: () => pattern, getData: () => data }),
  } as unknown as ArgumentsHost;

  return { client, host };
}

/**
 * What an `I18nValidationPipe` throws validating `payload` as `SearchStartDto`.
 * Its options are the defaults, not the gateway's: those decide which failures
 * a frame produces, not what this filter does with one, and the gateway's own
 * pipe runs in authenticated.gateway.integration.spec.ts. `SearchStartDto`'s
 * messages are catalog markers (#503), so a plain `ValidationPipe` would hand
 * the filter those rather than copy.
 */
function validationFailure(payload: object): Promise<I18nValidationException> {
  return failureOf(new I18nValidationPipe(), SearchStartDto, payload);
}

/** The exception `pipe` throws validating `payload` as `metatype`. */
function failureOf<E extends BadRequestException | I18nValidationException>(
  pipe: ValidationPipe,
  metatype: new () => object,
  payload: object,
): Promise<E> {
  return pipe.transform(payload, { type: 'body', metatype }).then(
    () => {
      throw new Error('expected the payload to fail validation');
    },
    (error: E) => error,
  );
}
