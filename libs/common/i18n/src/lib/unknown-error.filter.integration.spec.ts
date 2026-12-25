import { AuditContextService } from '@bge/actor-context';
import { I18N_CATALOG_DIR, i18nValidationMessage, t } from '@bge/i18n-core';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  NotFoundException,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { IsString } from 'class-validator';
import type { NextFunction, Request, Response } from 'express';
import { I18nModule, I18nService, I18nValidationExceptionFilter, I18nValidationPipe } from 'nestjs-i18n';
import { I18nExceptionFilter, WITHHELD_REQUEST_ADDRESS } from './i18n-exception.filter';
import { LocaleResolutionService } from './locale-resolution.service';
import { FALLBACK_LOCALE } from './locale.constants';
import type { SupportedLocalesService } from './supported-locales.service';
import { UnknownErrorFilter } from './unknown-error.filter';

/** The api's body limit, `MAX_REQUEST_BODY_BYTES` in `@bge/auth`. */
const BODY_LIMIT = 256 * 1024;

const FAILED_COPY =
  "Something went wrong on the server, so your request wasn't completed. Try again, and if it keeps happening, tell the server's admin";
const TOO_LARGE_COPY = 'This request was too large for the server to read, so nothing was changed';
const UNREADABLE_COPY = "The server couldn't read this request, so nothing was changed";
const PATH_UNREADABLE_COPY =
  "This address holds characters the server can't read. Check the address, or update the app";
const ROUTE_NOT_FOUND_COPY = 'Nothing on this server answers at this address. Check the address, or update the app';

/** Plain errors of the types Nest's own mapping picks out, with none of the fields a parser sets. */
const PLAIN_CAUSES: Readonly<Record<string, Error>> = {
  SyntaxError: new SyntaxError('ours'),
  URIError: new URIError('ours'),
};

class NamedDto {
  @IsString({ message: i18nValidationMessage('validation.isString') })
  name!: string;
}

/**
 * An error shaped as the `http-errors` package builds one, which body-parser
 * and Express raise. A plain error stands in, since the package is only a
 * transitive dependency here.
 */
const httpError = (message: string, status: number, expose: boolean) =>
  Object.assign(new Error(message), { status, statusCode: status, expose });

@Controller()
class TestController {
  @Get('boom')
  boom(): never {
    throw new Error('connect ECONNREFUSED postgres://bge:secret@db:5432');
  }

  @Get('http-error/:status/:expose')
  throwHttpError(@Param('status') status: string, @Param('expose') expose: string): never {
    throw httpError('unsupported charset "X-BOGUS"', Number(status), expose === 'true');
  }

  @Get('own-cause/:cause')
  throwOwnException(@Param('cause') cause: string): never {
    throw new BadRequestException('kept', { cause: PLAIN_CAUSES[cause] });
  }

  @Get('half-sent')
  halfSent(@Res() res: Response): never {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('partial');
    throw new Error('failed after the headers were sent');
  }

  @Post('named')
  named(@Body() dto: NamedDto): NamedDto {
    return dto;
  }

  @Get('languages/:id')
  language(@Param('id') id: string): never {
    throw new NotFoundException(t('errors.language.not_found', { id }));
  }
}

/**
 * The last-resort filter (#527, #1260) in a real HTTP app, behind the api's
 * two other global filters in their real order, with the real body parser and
 * catalog. Everything that isn't an `HttpException` reaches it: a bug's
 * `Error`, and the `http-errors` errors body-parser raises. Each must leave as
 * the error envelope with catalog copy, never the thrower's own text.
 */
describe('UnknownErrorFilter (integration, #527)', () => {
  let app: NestExpressApplication;
  let i18n: I18nService;
  let logged: jest.SpyInstance;
  let warned: jest.SpyInstance;
  const getLocale = jest.fn((): string | undefined => FALLBACK_LOCALE);
  // A second supported locale, so a header-resolved one is observable.
  const supportedLocales = { getSupportedTags: () => [FALLBACK_LOCALE, 'fr'] } as unknown as SupportedLocalesService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        I18nModule.forRoot({
          fallbackLanguage: FALLBACK_LOCALE,
          loaderOptions: { path: I18N_CATALOG_DIR, watch: false },
        }),
      ],
      controllers: [TestController],
      providers: [
        { provide: AuditContextService, useValue: { getLocale } },
        // Stands in for the api's list of routes whose last segment is withheld.
        {
          provide: WITHHELD_REQUEST_ADDRESS,
          useValue: (address: string) => (address.startsWith('/languages/private') ? '[withheld]' : undefined),
        },
        // The real header lookup, which reads no database.
        { provide: LocaleResolutionService, useValue: new LocaleResolutionService({} as never, supportedLocales) },
        // The api's order (apps/api app.module.ts). Nest tries global filters
        // in reverse registration order, so the catch-all is tried last.
        { provide: APP_FILTER, useClass: UnknownErrorFilter },
        { provide: APP_FILTER, useClass: I18nExceptionFilter },
        { provide: APP_FILTER, useValue: new I18nValidationExceptionFilter({ detailedErrors: false }) },
      ],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
    app.useBodyParser('json', { limit: BODY_LIMIT });
    app.useGlobalPipes(new I18nValidationPipe({ transform: true }));
    app.use('/unrouted', (_req: Request, _res: Response, next: NextFunction) =>
      next(httpError('ENOENT: no such file', 404, true)),
    );
    await app.listen(0);
    i18n = app.get(I18nService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    getLocale.mockReturnValue(FALLBACK_LOCALE);
    logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  const url = async (path: string) => `${await app.getUrl()}${path}`;

  describe('an error that is not an HttpException', () => {
    it("answers a 500 in the envelope with the catalog's copy, and none of the error's own text (#527)", async () => {
      const res = await fetch(await url('/boom'));
      const text = await res.text();

      expect(res.status).toBe(500);
      expect(JSON.parse(text)).toEqual({ statusCode: 500, error: 'Internal Server Error', message: FAILED_COPY });
      expect(text).not.toContain('ECONNREFUSED');
      expect(text).not.toContain('secret');
    });

    it('logs the error, as Nest does', async () => {
      await fetch(await url('/boom'));

      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('ECONNREFUSED') }),
      );
    });

    it("renders the copy in the request's locale (#527)", async () => {
      getLocale.mockReturnValue('fr');
      const translate = jest.spyOn(i18n, 'translate');

      await fetch(await url('/boom'));

      expect(translate).toHaveBeenCalledWith('errors.request.failed', expect.objectContaining({ lang: 'fr' }));
    });

    // Ending it would pass the partial body off as complete (#1860).
    it('destroys a response whose headers were already sent, rather than writing a second body', async () => {
      const read = fetch(await url('/half-sent')).then((res) => res.text());

      // Which of the two calls rejects depends on what had left the socket.
      await expect(read).rejects.toThrow(/fetch failed|terminated/);
    });
  });

  describe("body-parser's errors", () => {
    it('answers a body over the limit with a coded 413 (#527)', async () => {
      const res = await fetch(await url('/named'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x'.repeat(300 * 1024) }),
      });

      expect(res.status).toBe(413);
      await expect(res.json()).resolves.toEqual({
        statusCode: 413,
        error: 'Payload Too Large',
        code: 'REQUEST_TOO_LARGE',
        message: TOO_LARGE_COPY,
      });
      expect(logged).not.toHaveBeenCalled();
    });

    // In the api the parser runs before the locale middleware, so CLS holds no
    // locale yet: the request's Accept-Language picks it (#527).
    it("renders the 413 in the request's Accept-Language locale when CLS holds none (#527)", async () => {
      getLocale.mockReturnValue(undefined);
      const translate = jest.spyOn(i18n, 'translate');

      await fetch(await url('/named'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept-language': 'fr-CA, en;q=0.5' },
        body: JSON.stringify({ name: 'x'.repeat(300 * 1024) }),
      });

      expect(translate).toHaveBeenCalledWith('errors.request.too_large', expect.objectContaining({ lang: 'fr' }));
    });

    it("keeps another 4xx's status, and answers it with the catalog's copy rather than the parser's (#527)", async () => {
      const res = await fetch(await url('/named'), {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=x-bogus' },
        body: JSON.stringify({ name: 'Gloomhaven' }),
      });
      const text = await res.text();

      expect(res.status).toBe(415);
      expect(JSON.parse(text)).toEqual({
        statusCode: 415,
        error: 'Unsupported Media Type',
        code: 'REQUEST_UNREADABLE',
        message: UNREADABLE_COPY,
      });
      expect(text).not.toContain('charset');
      // The parser's text goes to the log only (#527).
      expect(warned).toHaveBeenCalledWith(expect.stringContaining('unsupported charset'));
    });

    // Nest maps it to a BadRequestException that carries the parser's text,
    // with the parser's error as its cause.
    it.each([
      ['cut off', '{"name":'],
      ['not an object', '"text"'],
    ])("answers malformed JSON (%s) with the coded 400, and logs the parser's text (#1261)", async (_, body) => {
      const res = await fetch(await url('/named'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({
        statusCode: 400,
        error: 'Bad Request',
        code: 'REQUEST_UNREADABLE',
        message: UNREADABLE_COPY,
      });
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned).toHaveBeenCalledWith(expect.stringContaining('JSON'));
      expect(logged).not.toHaveBeenCalled();
    });

    // The parser's text can quote the body, which may hold personal data or a
    // secret, so the warning names the failure without it (#1895).
    it.each([
      ['an unquoted value', '{"deviceId":b1f0c2d4e6}', 'b1f0c2d4e6'],
      ['a value that is not an object', '"b1f0c2d4e6"', 'b1f0c2d4e6'],
    ])('logs malformed JSON (%s) without quoting the body (#1895)', async (_, body, secret) => {
      const res = await fetch(await url('/named'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({ code: 'REQUEST_UNREADABLE' });
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned).toHaveBeenCalledWith(expect.stringContaining('not valid JSON (entity.parse.failed)'));
      expect(warned).not.toHaveBeenCalledWith(expect.stringContaining(secret));
    });

    it('keeps the position the parser states in the malformed-JSON warning (#1895)', async () => {
      await fetch(await url('/named'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{b1f0c2d4e6}',
      });

      expect(warned).toHaveBeenCalledWith(expect.stringMatching(/at position 1 \(line 1 column 2\)$/));
      expect(warned).not.toHaveBeenCalledWith(expect.stringContaining('b1f0c2d4e6'));
    });

    // The parser quotes a short body whole, so the body can hold text that reads
    // like a position (#1895).
    it.each(['at position 1234', 'line 1234 column 5'])(
      'logs no position the body itself wrote (%s) (#1895)',
      async (body) => {
        await fetch(await url('/named'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });

        expect(warned).toHaveBeenCalledTimes(1);
        expect(warned).toHaveBeenCalledWith(expect.stringContaining('not valid JSON (entity.parse.failed)'));
        expect(warned).not.toHaveBeenCalledWith(expect.stringContaining('1234'));
      },
    );

    it('keeps the position of text after the JSON (#1895)', async () => {
      await fetch(await url('/named'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1} b1f0c2d4e6',
      });

      expect(warned).toHaveBeenCalledWith(expect.stringMatching(/at position 8 \(line 1 column 9\)$/));
      expect(warned).not.toHaveBeenCalledWith(expect.stringContaining('b1f0c2d4e6'));
    });

    // The route matched, so it is no ROUTE_NOT_FOUND either.
    it('leaves an exposed 404 uncoded by the parser rules (#634)', async () => {
      const res = await fetch(await url('/http-error/404/true'));

      expect(res.status).toBe(404);
      await expect(res.json()).resolves.toEqual({ statusCode: 404, error: 'Not Found', message: UNREADABLE_COPY });
    });

    it('answers an exposed 404 a middleware raises on an unrouted path with ROUTE_NOT_FOUND (#634)', async () => {
      const res = await fetch(await url('/unrouted'));

      expect(res.status).toBe(404);
      await expect(res.json()).resolves.toEqual({
        statusCode: 404,
        error: 'Not Found',
        code: 'ROUTE_NOT_FOUND',
        message: ROUTE_NOT_FOUND_COPY,
      });
    });

    // A 413 is no exception: only an exposed one is the coded REQUEST_TOO_LARGE (#527).
    it.each(['415', '413'])('answers a %s the thrower marked unexposed as a 500, and logs it', async (status) => {
      const res = await fetch(await url(`/http-error/${status}/false`));

      expect(res.status).toBe(500);
      await expect(res.json()).resolves.toEqual({
        statusCode: 500,
        error: 'Internal Server Error',
        message: FAILED_COPY,
      });
      expect(logged).toHaveBeenCalled();
    });

    it('answers a 5xx as a 500 with no detail, and logs it', async () => {
      const res = await fetch(await url('/http-error/503/false'));
      const text = await res.text();

      expect(res.status).toBe(500);
      expect(JSON.parse(text)).toEqual({ statusCode: 500, error: 'Internal Server Error', message: FAILED_COPY });
      expect(text).not.toContain('charset');
      expect(logged).toHaveBeenCalled();
    });
  });

  describe('a path Express cannot decode', () => {
    it('answers with the coded 400, and none of the path (#1261)', async () => {
      const res = await fetch(await url('/languages/%FF'));
      const text = await res.text();

      expect(res.status).toBe(400);
      expect(JSON.parse(text)).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        code: 'REQUEST_PATH_UNREADABLE',
        message: PATH_UNREADABLE_COPY,
      });
      expect(text).not.toContain('%FF');
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned).toHaveBeenCalledWith(
        "Refused a request the server couldn't read (400): Failed to decode param '%FF'",
      );
      expect(logged).not.toHaveBeenCalled();
    });

    // The part that can't be decoded is what a log line would otherwise repeat.
    it('names no part of a path whose segment is withheld (#1548)', async () => {
      const res = await fetch(await url('/languages/private-%F0%9F%A6%A9%FF'));

      expect(res.status).toBe(400);
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned).toHaveBeenCalledWith(
        "Refused a request the server couldn't read (400): Failed to decode param '[withheld]'",
      );
    });

    // In the api the path is first decoded to match a wildcard route registered
    // ahead of the locale middleware, so CLS holds no locale yet (#1261).
    it("renders the 400 in the request's Accept-Language locale when CLS holds none (#1261)", async () => {
      getLocale.mockReturnValue(undefined);
      const translate = jest.spyOn(i18n, 'translate');

      await fetch(await url('/languages/%FF'), { headers: { 'accept-language': 'fr-CA, en;q=0.5' } });

      expect(translate).toHaveBeenCalledWith('errors.request.path_unreadable', expect.objectContaining({ lang: 'fr' }));
    });
  });

  describe('an HttpException', () => {
    it.each(Object.keys(PLAIN_CAUSES))(
      'keeps the message of our own exception whose cause is a plain %s (#1261)',
      async (cause) => {
        const res = await fetch(await url(`/own-cause/${cause}`));

        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ statusCode: 400, error: 'Bad Request', message: 'kept' });
        expect(warned).not.toHaveBeenCalled();
      },
    );

    it('still reaches the validation filter, which answers as before', async () => {
      const res = await fetch(await url('/named'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 42 }),
      });

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message: ['name must be a string'],
      });
    });

    it('still reaches I18nExceptionFilter, which answers as before', async () => {
      const res = await fetch(await url('/languages/42'));

      expect(res.status).toBe(404);
      await expect(res.json()).resolves.toEqual({
        statusCode: 404,
        error: 'Not Found',
        message: 'Language with id 42 not found',
      });
      expect(logged).not.toHaveBeenCalled();
    });
  });
});
