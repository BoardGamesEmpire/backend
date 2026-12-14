import type { DriverLogger, UpstreamFetch } from '@boardgamesempire/gateway-driver-contract';
import { fromAbortable } from '@boardgamesempire/gateway-driver-contract';
import type { Observable } from 'rxjs';
import { from, throwError, timer } from 'rxjs';
import { catchError, switchMap } from 'rxjs/operators';
import { fetchAccessToken, TWITCH_TOKEN_URL } from './client/fetch-access-token';
import type { IgdbRequest } from './client/igdb-client.interface';
import { IgdbHttpError } from './client/igdb-http.error';
import { IgdbQuery } from './client/igdb-query';

const UNAUTHORIZED = 401;
const TOO_MANY_REQUESTS = 429;

/** The wait before retrying a 429 whose `Retry-After` names none. */
export const DEFAULT_RATE_LIMIT_RETRY_MS = 1000;

export interface IgdbCallerOptions {
  /** IGDB's API. Defaults to `https://api.igdb.com/v4`. */
  baseUrl?: string;

  clientId: string;
  clientSecret: string;

  /** How the caller reaches IGDB and Twitch; it has no other way (#1082). */
  fetch: UpstreamFetch;

  logger: DriverLogger;

  /** The longest `Retry-After` a 429 is waited out for; longer fails at once (#1777). Defaults to 30 seconds. */
  maxRateLimitWaitMs?: number;

  /** The wait before retrying a 429 whose `Retry-After` names none. Defaults to 1 second. */
  rateLimitRetryMs?: number;

  /** Where the access token comes from. Defaults to Twitch's endpoint. */
  tokenUrl?: string;
}

/**
 * Runs requests against IGDB with an access token it keeps (#1082).
 *
 * Each attempt gets a fresh {@link IgdbQuery}, bound to the current token: a
 * query keeps its clauses, so sharing one between concurrent requests would
 * let their queries clobber each other. A 401 refreshes the token once, the
 * refresh shared by every call that sees one, then retries; a 429 waits, then
 * retries. Anything else propagates. Unsubscribing aborts the attempt.
 */
export class IgdbCaller {
  /**
   * Shared promise used as a mutex for token refresh. Concurrent 401
   * responses all await the same refresh rather than each triggering their
   * own token fetch.
   */
  private refreshing: Promise<void> | null = null;

  private accessToken = '';

  constructor(private readonly options: IgdbCallerOptions) {}

  /**
   * Fetch the first access token, so the first request does not pay the
   * refresh round trip. IGDB advises fetching lazily rather than refreshing
   * before expiry, so no renewal is scheduled — a 401 drives the next one.
   */
  async start(): Promise<void> {
    await this.refreshAccessToken();
  }

  call<T>(request: IgdbRequest<T>): Observable<T> {
    const attempt = () => fromAbortable((signal) => request(this.query(), signal));

    return attempt().pipe(
      catchError((err: unknown) => {
        if (err instanceof IgdbHttpError && err.status === UNAUTHORIZED) {
          this.options.logger.warn('Unauthorized error received, refreshing access token...');
          return from(this.refreshAccessToken()).pipe(switchMap(() => attempt()));
        }

        if (isRateLimit(err)) {
          const waitMs = err.retryAfterMs ?? this.options.rateLimitRetryMs ?? DEFAULT_RATE_LIMIT_RETRY_MS;
          if (waitMs > (this.options.maxRateLimitWaitMs ?? 30_000)) {
            this.options.logger.warn(`Rate limit exceeded, IGDB asked for ${waitMs}ms, longer than the caller waits`);
            return throwError(() => err);
          }

          this.options.logger.warn(`Rate limit exceeded, retrying request in ${waitMs}ms...`);
          return timer(waitMs).pipe(switchMap(() => attempt()));
        }

        return throwError(() => err);
      }),
    );
  }

  /** A fresh query bound to the current access token. Never cache or share it. */
  private query(): IgdbQuery {
    return new IgdbQuery({
      fetch: this.options.fetch,
      clientId: this.options.clientId,
      accessToken: this.accessToken,
      baseUrl: this.options.baseUrl,
    });
  }

  private refreshAccessToken(): Promise<void> {
    this.refreshing ??= this.performRefresh().finally(() => {
      this.refreshing = null;
    });

    return this.refreshing;
  }

  /**
   * Refresh the IGDB access token. Their recommendation is to NOT proactively
   * refresh the token before it expires, but instead to wait for a 401
   * response and then refresh and retry the request.
   * @see https://dev.twitch.tv/docs/authentication/refresh-tokens
   */
  private async performRefresh(): Promise<void> {
    const token = await fetchAccessToken(
      this.options.fetch,
      { client_id: this.options.clientId, client_secret: this.options.clientSecret },
      this.options.tokenUrl ?? TWITCH_TOKEN_URL,
    );

    this.accessToken = token.access_token;
    this.options.logger.info('IGDB access token refreshed');
  }
}

/** A 429 as the query throws it (#1777). */
export function isRateLimit(err: unknown): err is IgdbHttpError {
  return err instanceof IgdbHttpError && err.status === TOO_MANY_REQUESTS;
}
