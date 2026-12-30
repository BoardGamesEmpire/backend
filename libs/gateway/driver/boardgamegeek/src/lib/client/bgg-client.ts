import type { UpstreamFetch } from '@boardgamesempire/gateway-driver-contract';
import { discardBody } from '@boardgamesempire/gateway-driver-contract';
import { setTimeout as wait } from 'node:timers/promises';
import { BGG_RPG_LINE_TYPE } from '../constants';
import type {
  BggClientLike,
  BggFamilyQueryParams,
  BggRpgLineItemsQueryParams,
  BggRpgLineQueryParams,
  BggSearchQueryParams,
  BggThingQueryParams,
  BggUserQueryParams,
} from './bgg-client.interface';
import { BggHttpError } from './bgg-http.error';
import { parseFamilies, parseRpgLineItemIds, parseRpgLines, parseSearch, parseThings, parseUser } from './bgg-xml';

export const BGG_BASE_URL = 'https://boardgamegeek.com/xmlapi2';

const NOT_FOUND = 404;

export interface BggClientOptions {
  /** How many times to ask again after a 202 before giving up. Defaults to 5. */
  acceptedRetries?: number;

  /** How long to wait before asking again after a 202. Defaults to 6 seconds. */
  acceptedRetryMs?: number;

  /** BGG's API key, read on every request, so a new key reaches a running client (#1084). */
  apiKey: () => string;

  /** Defaults to {@link BGG_BASE_URL}. */
  baseUrl?: string;

  /** How the client reaches BGG; it has no other way (#1082). */
  fetch: UpstreamFetch;
}

type QueryValue = string | number | readonly (string | number)[] | undefined;

/**
 * A query string with each parameter in the order given, and each value
 * encoded, list items joined by commas. A parameter with no value is left
 * out.
 */
const queryString = (params: Readonly<Record<string, QueryValue>>): string =>
  Object.entries(params)
    .flatMap(([name, value]) => {
      if (value === undefined) {
        return [];
      }

      const values: readonly (string | number)[] =
        typeof value === 'string' || typeof value === 'number' ? [value] : value;
      return [`${name}=${values.map((each) => encodeURIComponent(each)).join(',')}`];
    })
    .join('&');

/** A `Retry-After` given in seconds, as milliseconds. A date, or nothing, gives undefined. */
const retryAfterMs = (header: string | null): number | undefined => {
  const seconds = header === null || header.trim() === '' ? NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
};

/**
 * BGG's XML API 2, through the fetch the client is handed (#1082). It asks
 * with the API key, waits out a 202 by asking again, and parses the answer
 * itself, keeping BGG's text as sent (#863). Any other status that isn't a
 * success fails with a {@link BggHttpError}. An aborted call stops at once,
 * between tries too.
 */
export function createBggClient(options: BggClientOptions): BggClientLike {
  const baseUrl = options.baseUrl ?? BGG_BASE_URL;
  const acceptedRetryMs = options.acceptedRetryMs ?? 6000;
  const acceptedRetries = options.acceptedRetries ?? 5;

  const get = async (endpoint: string, params: Readonly<Record<string, QueryValue>>, signal?: AbortSignal) => {
    const url = `${baseUrl}/${endpoint}?${queryString(params)}`;
    // Built per try, so a 202 retry sends whatever key is current (#1084).
    const ask = () =>
      options.fetch(url, { method: 'GET', headers: { Authorization: `Bearer ${options.apiKey()}` }, signal });

    let response = await ask();

    for (let retries = 0; response.status === 202 && retries < acceptedRetries; retries++) {
      await discardBody(response);
      await wait(acceptedRetryMs, undefined, { signal });
      response = await ask();
    }

    if (response.status === 202) {
      await discardBody(response);
      throw new Error(`BGG API still processing after ${acceptedRetries} retries`);
    }

    if (!response.ok) {
      await discardBody(response);
      throw new BggHttpError(response.status, url, retryAfterMs(response.headers.get('retry-after')));
    }

    return response.text();
  };

  return {
    family: {
      query: async (params: BggFamilyQueryParams, signal?: AbortSignal) =>
        parseFamilies(await get('family', { ...params }, signal)),
    },
    rpgLine: {
      query: async ({ id }: BggRpgLineQueryParams, signal?: AbortSignal) =>
        parseRpgLines(await get('family', { id, type: BGG_RPG_LINE_TYPE }, signal)),
    },
    rpgLineItems: {
      query: async ({ id }: BggRpgLineItemsQueryParams, signal?: AbortSignal) =>
        parseRpgLineItemIds(await get('family', { id, type: BGG_RPG_LINE_TYPE }, signal)),
    },
    thing: {
      query: async (params: BggThingQueryParams, signal?: AbortSignal) =>
        parseThings(await get('thing', { ...params }, signal)),
    },
    search: {
      query: async (params: BggSearchQueryParams, signal?: AbortSignal) => [
        parseSearch(await get('search', { ...params }, signal)),
      ],
    },
    user: {
      query: async (params: BggUserQueryParams, signal?: AbortSignal) => {
        try {
          return parseUser(await get('user', { ...params }, signal));
        } catch (err) {
          // BGG answers a name it doesn't know with a 404 and an HTML page,
          // not with a `<user>` element (checked live, #1226).
          if (err instanceof BggHttpError && err.status === NOT_FOUND) {
            return undefined;
          }

          throw err;
        }
      },
    },
  };
}
