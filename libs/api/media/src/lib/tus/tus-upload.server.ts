import { AuditContextService } from '@bge/actor-context';
import type { MediaUpload } from '@bge/database';
import { isPrismaDependentRecordNotFoundError } from '@bge/database';
import type { I18nTranslations } from '@bge/i18n';
import { CodedHttpException, renderErrorBody, t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Http } from '@status/codes';
import { FileStore } from '@tus/file-store';
import type { ServerOptions } from '@tus/server';
import { EVENTS, Server } from '@tus/server';
import type { CancellationContext, Upload } from '@tus/utils';
import { I18nService } from 'nestjs-i18n';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { toMediaContributionResponse, toMediaObjectResponse } from '../dto';
import { isMappableStorageError, storageRefusal } from '../filters/storage-exception.filter';
import { MediaObjectService } from '../media-object.service';
import { MediaUploadSettings } from '../upload/media-upload-settings';
import { MediaUploadService, uploadTooLarge } from '../upload/media-upload.service';
import { UploadStaging } from '../upload/upload-staging';
import { TUS_UPLOAD_PATH } from './tus-upload.route';
import { TusUploadStore } from './tus-upload.store';

/** How often, at most, bytes arriving keep an upload open for another idle window (#62). */
export const PROGRESS_TOUCH_INTERVAL_MS = 60_000;

const UPLOAD_EXPIRES = 'Upload-Expires';
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/** The request tus hands its hooks: srvx's, carrying the Node request it wraps. */
type TusRequest = Parameters<NonNullable<ServerOptions['onUploadFinish']>>[0];

/** What a hook may set on tus's answer. */
interface TusAnswer {
  readonly body: string;
  readonly headers: Record<string, string>;
  readonly status_code: number;
}

/**
 * tus's server, whose every error answer leaves as JSON (#62). The error hook
 * sets only the status and the body, and tus answers a few requests (no
 * `Tus-Resumable`, a header it can't read) without the hook at all, in plain
 * text. Both reach `write`, so it sets the type, and turns a plain body into
 * the envelope with `envelopeOf`.
 */
class EnvelopingServer extends Server {
  constructor(
    options: ConstructorParameters<typeof Server>[0],
    private readonly envelopeOf: (status: number) => string,
  ) {
    super(options);
  }

  override write(context: CancellationContext, headers: Headers, status: number, body?: string) {
    if (status < Http.BadRequest) {
      return super.write(context, headers, status, body);
    }

    headers.set('Content-Type', JSON_CONTENT_TYPE);
    // The hook's envelope is JSON; tus's own plain text never starts with `{`.
    return super.write(context, headers, status, body?.startsWith('{') ? body : this.envelopeOf(status));
  }
}

const uploadNotFound = (): CodedHttpException =>
  new CodedHttpException(Http.NotFound, 'UPLOAD_NOT_FOUND', t('errors.upload.not_found'));

/**
 * The tus server behind resumable uploads (#62), wrapped for the route that
 * hands it each request.
 *
 * The route authorizes a request before tus sees it (it opens the upload, or
 * finds the actor's own) and passes the upload along: tus names a new file
 * after it and reads every other request's id from it, never from the URL, so
 * tus only ever acts on the upload the route checked. Bytes go to the staging
 * folder through tus's `FileStore`, and tus's record of each upload is kept on
 * its row through {@link TusUploadStore}.
 *
 * Every answer tus gives that isn't a success is the error envelope with a code,
 * and the last request of an upload finishes it through `finalizeUpload`,
 * answering 200 with the media, as the multipart routes do, rather than tus's
 * bare 204: a tus client takes any 2xx, and the client needs the media's id.
 *
 * tus's locker is its in-memory default, so an upload in progress must keep
 * reaching the same api process: one instance, or sticky routing.
 */
@Injectable()
export class TusUploadServer {
  private readonly logger = new Logger(TusUploadServer.name);

  /** The upload the route authorized each request in flight for, by its Node request. */
  private readonly authorized = new WeakMap<object, MediaUpload>();

  /** When each upload with a request in flight was last kept open. */
  private readonly lastTouched = new Map<string, number>();

  private server: Server | undefined;

  constructor(
    private readonly staging: UploadStaging,
    private readonly store: TusUploadStore,
    private readonly settings: MediaUploadSettings,
    private readonly uploads: MediaUploadService,
    private readonly media: MediaObjectService,
    private readonly i18n: I18nService<I18nTranslations>,
    private readonly auditContext: AuditContextService,
  ) {}

  /**
   * The server, built on the first request rather than at boot: `FileStore`
   * creates its folder from its constructor and throws from a callback when it
   * can't, which would race `UploadStaging`'s own boot check of the folder, the
   * one that names it and `MEDIA_LOCAL_DISK_ROOT` (#62).
   */
  private get tus(): Server {
    this.server ??= this.createServer();

    return this.server;
  }

  private createServer(): Server {
    const server = new EnvelopingServer(
      {
        path: TUS_UPLOAD_PATH,
        relativeLocation: true,
        // The app's CORS middleware has already answered for the origin. tus
        // would otherwise overwrite it with `*`, which a request with
        // credentials can't use.
        allowedOrigins: () => false,
        exposedHeaders: [UPLOAD_EXPIRES],
        // No expiration of tus's own: the row's rolling idle window decides, and
        // the worker's sweep removes what outlives it.
        datastore: new FileStore({ directory: this.staging.dir, configstore: this.store }),
        maxSize: async () => Number((await this.settings.read()).maxUploadBytes),
        namingFunction: (req) => this.requireAuthorized(req).id,
        getFileIdFromRequest: (req) => this.authorizedFor(req)?.id,
        onUploadFinish: (req, upload) => this.finish(req, upload),
        onResponseError: (req, error) => this.answerError(req, error),
      },
      (status) => this.envelope(new CodedHttpException(status, 'UPLOAD_INVALID', t('errors.upload.invalid'))),
    );

    server.on(EVENTS.POST_RECEIVE, (_source: unknown, upload: Upload) => void this.progress(upload.id));

    return server;
  }

  /**
   * Hands a request to tus, for the upload the route authorized it for, if
   * any. Resolves once the answer is sent. Headers already set on `res` are
   * kept: tus's are merged with them.
   */
  async handle(req: IncomingMessage, res: ServerResponse, upload?: MediaUpload): Promise<void> {
    if (upload) {
      this.authorized.set(req, upload);
    }

    try {
      await this.tus.handle(req, res);
    } finally {
      if (upload) {
        this.authorized.delete(req);
        this.lastTouched.delete(upload.id);
      }
    }
  }

  /** Keeps an upload open for another idle window and returns its new expiry. Progress counts its minute from here. */
  async touch(id: string): Promise<Date> {
    const expiresAt = await this.uploads.touch(id);
    this.lastTouched.set(id, Date.now());

    return expiresAt;
  }

  /**
   * Bytes arrived for an upload: keeps it open, at most once a minute, so a
   * PATCH that takes longer than the idle window isn't swept mid-transfer. A
   * failure is logged, not thrown: the transfer goes on, and the next minute
   * tries again.
   */
  async progress(id: string): Promise<void> {
    const now = Date.now();
    const last = this.lastTouched.get(id);
    if (last !== undefined && now - last < PROGRESS_TOUCH_INTERVAL_MS) {
      return;
    }

    this.lastTouched.set(id, now);
    await this.uploads
      .touch(id)
      .catch((error: unknown) => logFailure(this.logger, `Upload ${id} could not be kept open`, error));
  }

  /**
   * The last byte of an upload arrived: keep its row from the sweep, then
   * finish it into media. A refusal answers with its own envelope and status;
   * `finalizeUpload` has already dropped the row and the staged file, so a
   * later HEAD answers 404 rather than offering a resumable ghost.
   */
  private async finish(req: TusRequest, upload: Upload): Promise<TusAnswer> {
    nodeResponseOf(req)?.removeHeader(UPLOAD_EXPIRES);

    try {
      const row = this.requireAuthorized(req);
      await this.keepForFinish(row.id);

      const { media, contribution } = await this.media.finalizeUpload(row, {
        path: this.staging.pathFor(row.id),
        size: BigInt(upload.offset),
      });

      return {
        status_code: Http.Ok,
        headers: { 'Content-Type': JSON_CONTENT_TYPE },
        body: JSON.stringify({
          media: toMediaObjectResponse(media),
          ...(contribution ? { contribution: toMediaContributionResponse(contribution) } : {}),
        }),
      };
    } catch (error) {
      return this.refusal(error);
    }
  }

  /** Touches the row before finishing; a row the sweep already took answers 404, and its staged file goes too. */
  private async keepForFinish(id: string): Promise<void> {
    try {
      await this.uploads.touch(id);
    } catch (error) {
      if (!isPrismaDependentRecordNotFoundError(error)) {
        throw error;
      }

      await this.staging
        .remove(id)
        .catch((cleanupError: unknown) =>
          logFailure(this.logger, `Staged file of swept upload ${id} could not be removed`, cleanupError),
        );
      throw uploadNotFound();
    }
  }

  /** A failed finish as tus's answer: the envelope of the refusal, or of the storage failure or server error behind it. */
  private refusal(error: unknown): TusAnswer {
    const headers: Record<string, string> = { 'Content-Type': JSON_CONTENT_TYPE };
    let exception: HttpException;

    if (error instanceof HttpException) {
      exception = error;
    } else if (isMappableStorageError(error)) {
      const refusal = storageRefusal(error);
      if (refusal.misconfigured) {
        logFailure(this.logger, 'Storage misconfiguration while finishing an upload', error);
      }

      if (refusal.retryAfterSeconds !== null) {
        headers['Retry-After'] = String(refusal.retryAfterSeconds);
      }

      exception = new HttpException(refusal.message, refusal.status, { cause: error });
    } else {
      logFailure(this.logger, 'An upload could not be finished', error);
      exception = new HttpException(t('errors.request.failed'), Http.InternalServerError, { cause: error });
    }

    return { status_code: exception.getStatus(), headers, body: this.envelope(exception) };
  }

  /**
   * One of tus's own refusals as the error envelope (#62). The expiry the
   * route set comes off the Node response: an error doesn't extend it.
   */
  private async answerError(
    req: TusRequest,
    error: Error | { body: string; status_code: number },
  ): Promise<{ body: string; status_code: number }> {
    nodeResponseOf(req)?.removeHeader(UPLOAD_EXPIRES);

    const exception = await this.tusRefusal(req, error);

    return { status_code: exception.getStatus(), body: this.envelope(exception) };
  }

  private async tusRefusal(
    req: TusRequest,
    error: Error | { body: string; status_code: number },
  ): Promise<HttpException> {
    const status = 'status_code' in error && typeof error.status_code === 'number' ? error.status_code : 500;

    if (status === Http.Conflict) {
      return new CodedHttpException(Http.Conflict, 'UPLOAD_OFFSET_MISMATCH', t('errors.upload.offset_mismatch'));
    }

    // tus answers 410 for a record whose file is gone; to a client it is the
    // same upload that isn't there.
    if (status === Http.NotFound || status === Http.Gone) {
      return uploadNotFound();
    }

    // A chunk past the size the upload declared when it started.
    if (status === Http.PayloadTooLarge) {
      return uploadTooLarge(this.authorizedFor(req)?.declaredBytes ?? (await this.settings.read()).maxUploadBytes);
    }

    // 501 is tus declining an extension the client asked for (Upload-Concat).
    if (status < Http.InternalServerError || status === Http.NotImplemented) {
      return new CodedHttpException(status, 'UPLOAD_INVALID', t('errors.upload.invalid'));
    }

    logFailure(this.logger, `tus answered ${status}`, error);
    return new HttpException(t('errors.request.failed'), status);
  }

  private envelope(exception: HttpException): string {
    return JSON.stringify(
      renderErrorBody(exception.getStatus(), exception.getResponse(), this.i18n, this.auditContext),
    );
  }

  private authorizedFor(req: TusRequest): MediaUpload | undefined {
    const node = req.runtime?.node?.req;

    return node ? this.authorized.get(node) : undefined;
  }

  private requireAuthorized(req: TusRequest): MediaUpload {
    const upload = this.authorizedFor(req);
    if (!upload) {
      throw new Error('tus reached a request the upload route did not authorize');
    }

    return upload;
  }
}

function nodeResponseOf(req: TusRequest): { removeHeader(name: string): void } | undefined {
  return req.runtime?.node?.res;
}
