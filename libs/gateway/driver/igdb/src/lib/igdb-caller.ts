import type { DriverLogger, UpstreamFetch } from '@boardgamesempire/gateway-driver-contract';
import { fromAbortable } from '@boardgamesempire/gateway-driver-contract';
import type { TrafficClass, UpstreamBudget } from '@boardgamesempire/gateway-pacing';
import { createUpstreamBudget } from '@boardgamesempire/gateway-pacing';
import type { Observable } from 'rxjs';
import { defer, of, throwError } from 'rxjs';
import { catchError, switchMap } from 'rxjs/operators';
import { fetchAccessToken, TWITCH_TOKEN_URL } from './client/fetch-access-token';
import type { IgdbRequest } from './client/igdb-client.interface';
import { IgdbHttpError } from './client/igdb-http.error';
import { IgdbQuery } from './client/igdb-query';
import { IGDB_BUDGET } from './igdb-budget';
import { IgdbThrottledError } from './igdb-throttled.error';

const UNAUTHORIZED = 401;
const TOO_MANY_REQUESTS = 429;

/**
 * The most refreshes one call takes part in after a 401. Past the first, a
 * refresh is retried once for any failure, and again only when it ended with
 * the call that started it. Each such failure is another call ending, so the
 * bound only matters if this call's own refreshes are refused (#1084).
 */
const MAX_REFRESH_ATTEMPTS = 4;

/** How long a 429 holds every query back; IGDB names no wait and allows 4 requests a second. */
const DEFAULT_RATE_LIMIT_RETRY_MS = 1000;

/** The Twitch application IGDB's API is asked for, id and secret as one pair. */
export interface IgdbCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface IgdbCallerOptions {
  /** IGDB's API. Defaults to `https://api.igdb.com/v4`. */
  baseUrl?: string;

  /** What admits each query. Defaults to a budget of the caller's own, with the limits IGDB publishes (#1006). */
  budget?: UpstreamBudget;

  /**
   * Read on every request, so a new pair reaches a running driver (#1084).
   * The id and secret come as one pair per use, so a rotation never mixes
   * the old id with the new secret. Pairs are compared by value, so the
   * getter may build a new object each time.
   */
  credentials: () => IgdbCredentials;

  /** How the caller reaches IGDB and Twitch; it has no other way (#1082). */
  fetch: UpstreamFetch;

  logger: DriverLogger;

  /** How long a 429 holds every query back, its own retry included. Defaults to 1 second. */
  rateLimitRetryMs?: number;

  /** Where the access token comes from. Defaults to Twitch's endpoint. */
  tokenUrl?: string;
}

/** An access token and the pair it was issued to, which IGDB wants to see together. */
interface IssuedToken {
  readonly credentials: IgdbCredentials;
  readonly value: string;
}

/** How long one call has waited for room so far, its retry included. */
interface Waiting {
  ms: number;
}

/** A token refresh under way, and the pair it asks for. */
interface Refresh {
  readonly credentials: IgdbCredentials;
  readonly done: Promise<void>;
}

/**
 * Runs requests against IGDB with an access token it keeps (#1082).
 *
 * Each attempt gets a fresh {@link IgdbQuery}, bound to the current token: a
 * query keeps its clauses, so sharing one between concurrent requests would
 * let their queries clobber each other. A 401 refreshes the token once, the
 * refresh shared by every call that sees one, then retries; a 429 retries
 * once. Anything else propagates. Unsubscribing aborts the attempt.
 *
 * The budget admits every query before it is sent, a retry included, so the
 * caller stays inside IGDB's limits. A live call waits for room, and a
 * background call fails at once without it. The budget is told of every 429,
 * and then holds all queries back for `rateLimitRetryMs`, so a live call's
 * retry waits that long and a background call's is refused. A live call's
 * retry has only what its first attempt left of the longest wait. A call that
 * the limits hold back fails with an {@link IgdbThrottledError}. Token requests
 * draw on no budget: they go to Twitch (#1006).
 *
 * A token belongs to the credentials it was issued to. Once the credentials
 * change, a new token is fetched before the next query, and a query always
 * carries the client id its token was issued to. A query already waiting for
 * room as they change goes out under the old pair. A refresh for the old pair
 * is never shared with a call under the new one. Its token is dropped if a
 * refresh for the new pair has replaced it, and otherwise kept until the next
 * query, which sees the old pair on it and fetches another (#1084).
 *
 * A refresh belongs to the call that started it, and a plugin's fetch refuses
 * once that call has ended, so the refresh can fail for a reason that is not
 * a waiting call's own. A call still subscribed then joins the next shared
 * refresh. That one belongs to whichever waiting call reaches it first and can
 * end the same way, so a call keeps joining while a refresh fails because its
 * call ended, up to {@link MAX_REFRESH_ATTEMPTS}. Any other failure is retried
 * once, and the call fails with the last error (#1084).
 */
export class IgdbCaller {
  private readonly budget: UpstreamBudget;
  private readonly rateLimitRetryMs: number;

  /**
   * The refresh under way, used as a mutex. Concurrent 401 responses under
   * one pair all await the same refresh rather than each triggering their own
   * token fetch.
   */
  private refreshing: Refresh | null = null;

  /** Null until the first refresh: a query then goes out without a token, and its 401 fetches one. */
  private token: IssuedToken | null = null;

  constructor(private readonly options: IgdbCallerOptions) {
    this.budget = options.budget ?? createUpstreamBudget(IGDB_BUDGET);
    this.rateLimitRetryMs = options.rateLimitRetryMs ?? DEFAULT_RATE_LIMIT_RETRY_MS;
  }

  /**
   * Fetch the first access token, so the first request does not pay the
   * refresh round trip. IGDB advises fetching lazily rather than refreshing
   * before expiry, so no renewal is scheduled — a 401 drives the next one.
   */
  async start(): Promise<void> {
    await this.refreshAccessToken();
  }

  call<T>(request: IgdbRequest<T>, trafficClass: TrafficClass = 'live'): Observable<T> {
    return defer(() => this.callOnce(request, trafficClass, { ms: 0 }));
  }

  private callOnce<T>(request: IgdbRequest<T>, trafficClass: TrafficClass, waited: Waiting): Observable<T> {
    const attempt = () =>
      this.tokenForCurrentCredentials().pipe(switchMap(() => this.sendAdmitted(request, trafficClass, waited)));

    return attempt().pipe(
      catchError((err: unknown) => {
        if (err instanceof IgdbHttpError && err.status === UNAUTHORIZED) {
          this.options.logger.warn('Unauthorized error received, refreshing access token...');
          return this.refreshForCall().pipe(switchMap(() => attempt()));
        }

        if (isRateLimit(err)) {
          this.options.logger.warn(`Rate limit exceeded, holding queries back for ${this.rateLimitRetryMs} ms...`);
          return attempt();
        }

        return throwError(() => err);
      }),

      // A 429 that the retry drew as well.
      catchError((err: unknown) =>
        throwError(() => (isRateLimit(err) ? new IgdbThrottledError(this.rateLimitRetryMs) : err)),
      ),
    );
  }

  /**
   * Sends a query once the budget admits it, and gives its slot back however
   * the query ends. Unsubscribing ends the wait too (#1006). What it waits is
   * added to `waited`.
   *
   * The query is sent from here, after the `await`, and never from a callback
   * of the budget's: a plugin's fetch belongs to the call whose async context
   * it runs in, and the `await` keeps that context.
   */
  private sendAdmitted<T>(request: IgdbRequest<T>, trafficClass: TrafficClass, waited: Waiting): Observable<T> {
    return fromAbortable(async (signal) => {
      const asked = { route: 'query', signal, trafficClass, waitedMs: waited.ms };
      const askedAt = performance.now();
      const admission = await this.budget.admit(asked);
      waited.ms += performance.now() - askedAt;

      if (!admission.admitted) {
        throw new IgdbThrottledError(admission.retryAfterMs);
      }

      try {
        // The call can end between being admitted and being sent.
        signal.throwIfAborted();

        return await request(this.query(), signal);
      } catch (err) {
        if (isRateLimit(err)) {
          // Before the slot is given back, or a waiting call would go out through it.
          this.budget.observe(asked, { kind: 'throttled', retryAfterMs: this.rateLimitRetryMs });
        }

        throw err;
      } finally {
        admission.release();
      }
    });
  }

  /**
   * Emits at once while the token belongs to the current credentials, and
   * refreshes it first when they have changed. Checked again after the
   * refresh, since they can change while it runs.
   */
  private tokenForCurrentCredentials(): Observable<void> {
    return defer(() => {
      if (this.token === null || isSamePair(this.token.credentials, this.options.credentials())) {
        return of(undefined);
      }

      this.options.logger.info('IGDB credentials changed, refreshing access token...');
      return this.refreshForCall().pipe(switchMap(() => this.tokenForCurrentCredentials()));
    });
  }

  /** The shared refresh, joined again while it fails as {@link IgdbCaller} describes. */
  private refreshForCall(attempt = 1): Observable<void> {
    return defer(() => this.refreshAccessToken()).pipe(
      catchError((refreshErr: unknown) => {
        const retry = attempt < MAX_REFRESH_ATTEMPTS && (attempt === 1 || endedWithItsCall(refreshErr));

        if (!retry) {
          return throwError(() => refreshErr);
        }

        this.options.logger.warn(`IGDB access token refresh failed, retrying: ${failureKind(refreshErr)}`);
        return this.refreshForCall(attempt + 1);
      }),
    );
  }

  /**
   * A fresh query bound to the current access token and the client id it was
   * issued to. Never cache or share it.
   */
  private query(): IgdbQuery {
    const { clientId } = this.token?.credentials ?? this.options.credentials();

    return new IgdbQuery({
      fetch: this.options.fetch,
      clientId,
      accessToken: this.token?.value ?? '',
      baseUrl: this.options.baseUrl,
    });
  }

  /** The refresh under way for the current credentials, or a new one, which replaces a refresh for older ones. */
  private refreshAccessToken(): Promise<void> {
    const credentials = this.options.credentials();

    if (this.refreshing !== null && isSamePair(this.refreshing.credentials, credentials)) {
      return this.refreshing.done;
    }

    const refresh: Refresh = {
      credentials,
      done: this.fetchToken(credentials)
        .then((token) => {
          // Replaced meanwhile by a refresh for newer credentials: that one's token stands.
          // Not replaced, the token is kept even if its pair is old by now: with no token
          // at all, the next query would go out without one and spend its retry on the 401.
          if (this.refreshing === refresh) {
            this.token = token;
            this.options.logger.info('IGDB access token refreshed');
          }
        })
        .finally(() => {
          if (this.refreshing === refresh) {
            this.refreshing = null;
          }
        }),
    };
    this.refreshing = refresh;

    return refresh.done;
  }

  /**
   * Fetch an IGDB access token. Their recommendation is to NOT proactively
   * refresh the token before it expires, but instead to wait for a 401
   * response and then refresh and retry the request.
   * @see https://dev.twitch.tv/docs/authentication/refresh-tokens
   */
  private async fetchToken(credentials: IgdbCredentials): Promise<IssuedToken> {
    const token = await fetchAccessToken(
      this.options.fetch,
      { client_id: credentials.clientId, client_secret: credentials.clientSecret },
      this.options.tokenUrl ?? TWITCH_TOKEN_URL,
    );

    return { credentials, value: token.access_token };
  }
}

const isSamePair = (a: IgdbCredentials, b: IgdbCredentials): boolean =>
  a.clientId === b.clientId && a.clientSecret === b.clientSecret;

/**
 * What a failed refresh says about itself without its text, which a plugin's
 * fetch may build from the token URL, and that URL carries the client secret.
 */
const failureKind = (err: unknown): string => {
  if (!(err instanceof Error)) {
    return typeof err;
  }

  const code =
    'code' in err && (typeof err.code === 'number' || typeof err.code === 'string') ? `, code ${err.code}` : '';

  return `${err.name}${code}`;
};

/**
 * A refresh a plugin's fetch refused because the call it ran under had ended.
 * Matched by code: the driver does not depend on the plugin runtime.
 */
const endedWithItsCall = (err: unknown): boolean =>
  err instanceof Error && 'code' in err && err.code === 'PLUGIN_CALL_ENDED';

/** A 429 as the query throws it. */
const isRateLimit = (err: unknown): boolean => err instanceof IgdbHttpError && err.status === TOO_MANY_REQUESTS;
