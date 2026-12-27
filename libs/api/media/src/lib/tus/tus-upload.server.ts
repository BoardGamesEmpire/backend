import { AuditContextService } from '@bge/actor-context';
import type { MediaUpload } from '@bge/database';
import { DatabaseService } from '@bge/database';
import type { I18nTranslations } from '@bge/i18n';
import {
  asAccountDeleted,
  asDatabaseUnavailable,
  asTransactionDeadlock,
  CodedHttpException,
  renderErrorBody,
  t,
} from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { CORS_EXPOSED_HEADERS } from '@bge/shared';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Http } from '@status/codes';
import type { ServerOptions } from '@tus/server';
import { EVENTS, Server } from '@tus/server';
import type { CancellationContext, Upload } from '@tus/utils';
import { I18nService } from 'nestjs-i18n';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { toMediaContributionResponse, toMediaObjectResponse } from '../dto';
import { MediaObjectService } from '../media-object.service';
import { isStorageError, storageRefusal } from '../storage-refusal';
import { MediaUploadSettings } from '../upload/media-upload-settings';
import {
  MediaUploadService,
  uploadAlreadyFinishing,
  uploadNotFound,
  uploadTooLarge,
} from '../upload/media-upload.service';
import { UploadStaging } from '../upload/upload-staging';
import { TusFileStore } from './tus-file-store';
import { TUS_UPLOAD_PATH, UPLOAD_EXPIRES } from './tus-upload.route';
import { TusUploadStore } from './tus-upload.store';

/** How often, at most, bytes arriving keep an upload open for another idle window (#62). */
export const PROGRESS_TOUCH_INTERVAL_MS = 60_000;

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/** The request tus hands its hooks: srvx's, carrying the Node request it wraps. */
type TusRequest = Parameters<NonNullable<ServerOptions['onUploadFinish']>>[0];

/** A request the route handed tus for an upload, while tus runs it. */
interface InFlight {
  readonly res: ServerResponse;
}

/** A part whose bytes are arriving. */
interface PartInProgress {
  readonly request: InFlight | undefined;

  /** When its upload was last kept open. */
  touchedAt: number;
}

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
 * An upload sent whole with its creation answers 201, with its `Location`, as
 * the creation-with-upload extension asks.
 *
 * Bytes, not requests, keep an upload open: a part's first bytes renew its
 * idle window, and so does tus's progress event, at most once a minute, while
 * a long part goes on.
 *
 * tus's locker is its in-memory default, so an upload in progress must keep
 * reaching the same api process: one instance, or sticky routing.
 */
@Injectable()
export class TusUploadServer {
  private readonly logger = new Logger(TusUploadServer.name);

  /** The upload the route authorized each request in flight for, by its Node request. */
  private readonly authorized = new WeakMap<object, MediaUpload>();

  /** The part arriving for each upload, by the upload's id, until it is answered. */
  private readonly parts = new Map<string, PartInProgress>();

  /** The request tus is running, for the store's write and the hooks inside it. */
  private readonly requests = new AsyncLocalStorage<InFlight>();

  private server: Server | undefined;

  constructor(
    private readonly staging: UploadStaging,
    private readonly store: TusUploadStore,
    private readonly settings: MediaUploadSettings,
    private readonly uploads: MediaUploadService,
    private readonly media: MediaObjectService,
    private readonly i18n: I18nService<I18nTranslations>,
    private readonly auditContext: AuditContextService,
    private readonly db: DatabaseService,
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
        // tus writes this header itself, in place of the CORS middleware's, so
        // the api's own list goes in beside tus's (#1507, #202).
        exposedHeaders: [UPLOAD_EXPIRES, ...CORS_EXPOSED_HEADERS],
        // No expiration of tus's own: the row's rolling idle window decides, and
        // the worker's sweep removes what outlives it.
        datastore: new TusFileStore(
          { directory: this.staging.dir, configstore: this.store },
          { receiving: (id) => this.receiving(id), remove: (id) => this.terminate(id) },
        ),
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
    if (!upload) {
      await this.tus.handle(req, res);
      return;
    }

    this.authorized.set(req, upload);
    const request: InFlight = { res };
    try {
      await this.requests.run(request, () => this.tus.handle(req, res));
    } finally {
      this.authorized.delete(req);
      this.endPart(upload.id, res);
    }
  }

  /**
   * Bytes are arriving for an upload: keeps it open, at most once a minute
   * after its part's first bytes, so a PATCH that takes longer than the idle
   * window isn't swept mid-transfer, and its answer names the new expiry. Only
   * while a request is sending them; a failure is logged, not thrown: the
   * transfer goes on, and the next minute tries again.
   */
  async progress(id: string): Promise<void> {
    const now = Date.now();
    const part = this.parts.get(id);
    if (!part || now - part.touchedAt < PROGRESS_TOUCH_INTERVAL_MS) {
      return;
    }

    part.touchedAt = now;
    await this.keepOpen(id, part);
  }

  /** Renews an upload's idle window for the part arriving, and puts the new expiry on the part's answer. */
  private async keepOpen(id: string, part: PartInProgress): Promise<void> {
    try {
      const expiresAt = await this.uploads.touch(id);
      // Expired since the route found it, or swept: finishing it answers 404,
      // and until then its answers keep the expiry that has passed.
      if (expiresAt === null) {
        return;
      }

      // A renewal that lands once the part is being answered is too late: a
      // finished or refused upload's answer has no expiry.
      if (part.request && this.parts.get(id) === part && !part.request.res.headersSent) {
        part.request.res.setHeader(UPLOAD_EXPIRES, expiresAt.toUTCString());
      }
    } catch (error) {
      logFailure(this.logger, `Upload ${id} could not be kept open`, error);
    }
  }

  /**
   * What to run when a part's first bytes arrive: renew the upload's idle
   * window, and answer the new expiry. Read from inside the request, as the
   * store starts writing, so it knows the request's response.
   */
  private receiving(id: string): () => Promise<void> {
    const request = this.requests.getStore();

    return async () => {
      const part: PartInProgress = { request, touchedAt: Date.now() };
      this.parts.set(id, part);
      await this.keepOpen(id, part);
    };
  }

  /** Cancels an upload: its row first, refused while a finalize holds it, then its staged file. */
  private async terminate(id: string): Promise<void> {
    if (!(await this.store.deleteUnclaimed(id))) {
      throw uploadAlreadyFinishing();
    }

    await this.staging.remove(id);
  }

  /**
   * The last byte of an upload arrived: keep its row from the sweep, then
   * finish it into media. A refusal answers with its own envelope and status;
   * `finalizeUpload` has already dropped the row and the staged file, so a
   * later HEAD answers 404 rather than offering a resumable ghost. An outage
   * of storage or the database is no refusal: `finalizeUpload` keeps the
   * upload, and an empty PATCH at its end finishes it later. Not when bytes
   * already stored couldn't be removed, which takes storage failing part way
   * through its `put` or between that and the delete after a failed
   * transaction: the row stays claimed for the sweep, so the retry answers
   * 409 and HEAD 404. Nor when the database went down at the commit and stayed
   * down, so that it isn't known whether the upload became media. Nor for an
   * upload sent whole with its creation, whose route drops it, as its client
   * never got a Location.
   */
  private async finish(req: TusRequest, upload: Upload): Promise<TusAnswer> {
    this.dropExpiry(req, upload.id);

    try {
      const row = this.requireAuthorized(req);
      // A finish in progress isn't idle: renew the window before it, even
      // for an empty retry, so the sweep can't take the upload mid-put.
      await this.keepForFinish(row.id);

      const { media, contribution } = await this.media.finalizeUpload(row, {
        path: this.staging.pathFor(row.id),
        size: BigInt(upload.offset),
      });

      return {
        status_code: req.method === 'POST' ? Http.Created : Http.Ok,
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

  /**
   * Touches the row before finishing. An upload that expired, or that the sweep
   * took, answers 404, and its staged file goes.
   */
  private async keepForFinish(id: string): Promise<void> {
    if ((await this.uploads.touch(id)) !== null) {
      return;
    }

    await this.staging
      .remove(id)
      .catch((cleanupError: unknown) =>
        logFailure(this.logger, `Staged file of expired upload ${id} could not be removed`, cleanupError),
      );
    throw uploadNotFound();
  }

  /** A failed finish as tus's answer: the envelope of the refusal, or of the storage failure or server error behind it. */
  private async refusal(error: unknown): Promise<TusAnswer> {
    const headers: Record<string, string> = { 'Content-Type': JSON_CONTENT_TYPE };
    let exception: HttpException;

    const known = error instanceof HttpException ? error : await this.databaseRefusal(error);
    if (known) {
      exception = known;
    } else if (isStorageError(error)) {
      const refusal = storageRefusal(error, this.logger);
      if (refusal.retryAfterSeconds !== null) {
        headers['Retry-After'] = String(refusal.retryAfterSeconds);
      }

      exception = refusal.exception;
    } else {
      logFailure(this.logger, 'An upload could not be finished', error);
      exception = new HttpException(t('errors.request.failed'), Http.InternalServerError, { cause: error });
    }

    return { status_code: exception.getStatus(), headers, body: this.envelope(exception) };
  }

  /**
   * The answer to a database outage, logged, to a deadlock, or to a write
   * whose uploader's account was deleted meanwhile, or `undefined` for any
   * other error. The HTTP fallback filter and the api's interceptors give the
   * same ones everywhere else, but tus answers its own requests, so they never
   * reach any of them (#1172, #398, #1824).
   */
  private async databaseRefusal(error: unknown): Promise<HttpException | undefined> {
    const outage = asDatabaseUnavailable(error);
    if (outage) {
      logFailure(this.logger, 'Answered 503: the database could not be reached', error);
      return outage;
    }

    return asTransactionDeadlock(error) ?? asAccountDeleted(error, this.db, this.auditContext.getActor());
  }

  /**
   * One of tus's own refusals, or ours from inside it, as the error envelope
   * (#62). The expiry the route set comes off the Node response: an error
   * answer makes no promise about it.
   */
  private async answerError(
    req: TusRequest,
    error: Error | { body: string; status_code: number },
  ): Promise<{ body: string; status_code: number }> {
    this.dropExpiry(req, this.authorizedFor(req)?.id);

    const exception = await this.tusRefusal(req, error);

    return { status_code: exception.getStatus(), body: this.envelope(exception) };
  }

  private async tusRefusal(
    req: TusRequest,
    error: Error | { body: string; status_code: number },
  ): Promise<HttpException> {
    // Thrown by the store's termination, which refuses a claimed upload.
    if (error instanceof HttpException) {
      return error;
    }

    // tus reads and writes its record of the upload itself, so the database
    // can fail inside it, after the route found the upload.
    const databaseRefusal = await this.databaseRefusal(error);
    if (databaseRefusal) {
      return databaseRefusal;
    }

    const status = 'status_code' in error && typeof error.status_code === 'number' ? error.status_code : 500;

    if (status === Http.Conflict) {
      return new CodedHttpException(Http.Conflict, 'UPLOAD_OFFSET_MISMATCH', t('errors.upload.offset_mismatch'));
    }

    // tus answers 410 for a record whose file is gone; to a client it is the
    // same upload that isn't there.
    if (status === Http.NotFound || status === Http.Gone) {
      return uploadNotFound();
    }

    // A part past the size the upload declared when it started.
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

  /** Takes the expiry off the request's answer, for good: a renewal still under way won't put it back. */
  private dropExpiry(req: TusRequest, id: string | undefined): void {
    const res = req.runtime?.node?.res;
    if (id !== undefined && res) {
      this.endPart(id, res);
    }

    res?.removeHeader(UPLOAD_EXPIRES);
  }

  /** Forgets the part that arrived on the request `res` answers. Another request's part of the upload stays. */
  private endPart(id: string, res: object): void {
    if (this.parts.get(id)?.request?.res === res) {
      this.parts.delete(id);
    }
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
