import type { Observable } from 'rxjs';
import type { BggFamily, BggRpgLine, BggSearchResult, BggThing, BggThingId, BggUser } from '../types';

/**
 * Parameters for the BGG `/thing` endpoint.
 *
 * `id` accepts a single id or a comma-separated list (BGG returns up to
 * 20 things per call before throttling). `stats=1` enables the
 * `statistics.ratings` block. `type` filters which subtype of thing is
 * accepted — useful when querying an id that exists in multiple domains.
 */
export interface BggThingQueryParams {
  id: number | number[];
  stats?: 0 | 1;
  type?: string | string[];
  versions?: 0 | 1;
}

/**
 * Parameters for the BGG `/search` endpoint.
 *
 * `query` is the free-text search term. `type` restricts results to the
 * given thing type(s); BGG returns BoardGame + BoardGameExpansion +
 * VideoGame + RPG mixed otherwise. `exact=1` switches to an exact-name
 * match (useful for disambiguation flows).
 */
export interface BggSearchQueryParams {
  exact?: 0 | 1;
  query: string;
  type?: string | string[];
}

/**
 * Parameters for the BGG `/family` endpoint: the family's id, and the one
 * family type the driver asks for (#1450).
 */
export interface BggFamilyQueryParams {
  id: number;
  type: 'boardgamefamily';
}

/** Parameters for the RPG lines `/family` is asked for: their ids, all in one call (#1575). */
export interface BggRpgLineQueryParams {
  id: number[];
}

/** Parameters for one RPG line's list of things (#1576). */
export interface BggRpgLineItemsQueryParams {
  id: number;
}

/**
 * Parameters for the BGG `/user` endpoint: `name` is the username, which BGG
 * matches without regard to capitalisation (#1226).
 */
export interface BggUserQueryParams {
  name: string;
}

/**
 * The BGG queries the driver makes. `createBggClient` answers them over the
 * fetch the driver is handed, and tests stand in for it. A query's signal
 * aborts the call (#1082).
 */
export interface BggClientLike {
  family: {
    /**
     * The families BGG answers for the id: the one family, or none when BGG
     * has no such family. Its members are read only for a series or a
     * universe (#1450).
     */
    query(params: BggFamilyQueryParams, signal?: AbortSignal): Promise<BggFamily[]>;
  };

  rpgLine: {
    /**
     * The RPG lines `/family` answers for the ids, leaving out an id that
     * names none, a family of another type included (#1575).
     */
    query(params: BggRpgLineQueryParams, signal?: AbortSignal): Promise<BggRpgLine[]>;
  };

  rpgLineItems: {
    /**
     * The things the line lists, or undefined when BGG has no such line
     * (#1576). It asks what `rpgLine` asks, and reads the other links.
     */
    query(params: BggRpgLineItemsQueryParams, signal?: AbortSignal): Promise<BggThingId[] | undefined>;
  };

  search: {
    query(params: BggSearchQueryParams, signal?: AbortSignal): Promise<BggSearchResult[]>;
  };

  thing: {
    query(params: BggThingQueryParams, signal?: AbortSignal): Promise<BggThing[]>;
  };

  user: {
    /** The user BGG has by that name, or undefined when it has none (#1226). */
    query(params: BggUserQueryParams, signal?: AbortSignal): Promise<BggUser | undefined>;
  };
}

/**
 * A unit of work that takes the BGG client and produces an Observable of
 * its result. Request factories must be lazy — each subscription
 * (initial or retry) re-invokes the underlying client method, typically
 * via an internal `defer(() => client.method(...))`.
 */
export type BggRequest<T> = (client: BggClientLike) => Observable<T>;
