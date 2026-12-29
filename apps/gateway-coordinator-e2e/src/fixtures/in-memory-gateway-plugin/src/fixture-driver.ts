import type { DataGatewayDriver, DataGatewayDriverFactory } from '@boardgamesempire/gateway-driver-contract';
import { InMemoryGatewayDriver } from '@boardgamesempire/gateway-driver-contract-testing';
import type { PluginContext, PluginFactory } from '@boardgamesempire/plugin-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import type { Observable } from 'rxjs';
import { defer, map, of } from 'rxjs';
import type { FixtureBuild } from '../../../support/fixture-build.js';

/**
 * The driver every entry of the e2e suite's data-gateway plugin builds on
 * (#1083): the contract's in-memory driver over one game, one product and one
 * upstream account, declaring Search, Fetch, FetchGames, FindUpstreamAccount
 * and SearchProducts, with the probes a spec reads the plugin's context
 * through. Each entry bundles this module into its own file.
 *
 * `__FIXTURE_BUILD__` is defined at bundle time (`placeFixturePlugin`), so
 * two bundles of an entry can be two versions of the plugin.
 */
declare const __FIXTURE_BUILD__: FixtureBuild;

export const build = __FIXTURE_BUILD__;

/** The process the plugin's code runs in, as the process probe reports it (#197). */
export interface WhereItRuns {
  /** Whether Node lets this process open network connections: false under the permission model's flags. */
  readonly networkAllowed: boolean;

  readonly parentPid: number;
  readonly pid: number;
}

/** Node's permission model, which `process.permission` holds only while the model is on. */
interface PermissionModel {
  has(scope: string): boolean;
}

const game: proto.GameData = {
  externalId: build.game.externalId,
  title: build.game.title,
  contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
  gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
  designers: [],
  artists: [],
  publishers: [],
  mechanics: [],
  categories: [],
  families: [],
  baseGameExternalIds: [],
  platforms: [],
  releases: [],
  themes: [],
  ageRatings: [],
  metadataKeys: [],
  metadataValues: [],
  dlc: [],
  crossReferences: [],
  worksWithExternalIds: [],
  contentExternalIds: [],
  bundleExternalIds: [],
};

const searchResult: proto.GameSearchData = {
  externalId: build.game.externalId,
  title: build.game.title,
  contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
  gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
  baseGameExternalIds: [],
  availablePlatforms: [],
  availableReleases: [],
  crossReferences: [],
};

const productSearchResult: proto.ProductSearchData = {
  externalId: build.product.externalId,
  title: build.product.title,
  kind: proto.ProductKind.PRODUCT_KIND_BOOK,
  gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
  gameLinks: [],
  versions: [],
};

/** The process this code runs in, and whether Node's permission model keeps it off the network (#197). */
function whereItRuns(): WhereItRuns {
  const { permission } = process as { readonly permission?: PermissionModel };

  return { pid: process.pid, parentPid: process.ppid, networkAllowed: permission?.has('net') ?? true };
}

export class FixtureDriver extends InMemoryGatewayDriver {
  constructor(private readonly context: PluginContext) {
    super({
      gatewayName: context.slug,
      capabilities: [
        proto.Capability.CAPABILITY_SEARCH,
        proto.Capability.CAPABILITY_FETCH,
        proto.Capability.CAPABILITY_FETCH_GAMES,
        proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT,
        proto.Capability.CAPABILITY_SEARCH_PRODUCTS,
      ],
      fetchGamesMaxIds: build.fetchGamesMaxIds,
      searchResults: [searchResult],
      productSearchResults: [productSearchResult],
      games: [game],
      upstreamAccountsByUsername: {
        [build.upstreamAccount.username]: {
          externalId: build.upstreamAccount.externalId,
          displayName: build.upstreamAccount.displayName,
          profileUrl: build.upstreamAccount.profileUrl,
        },
      },
    });
  }

  /** The build's version, where the in-memory driver reports a fixed one. */
  override ping(request: proto.GatewayPingRequest): Observable<proto.GatewayPingResponse> {
    return super.ping(request).pipe(map((pong) => ({ ...pong, gatewayVersion: build.version })));
  }

  /**
   * The probes' external IDs answer with what the plugin's context holds,
   * read when the answer is subscribed to, which is when a real driver would
   * do its work: the actor this code runs as, whether the server secret
   * `token` is set (#581), never its value, or the process this code runs in
   * (#197). Any other ID is the in-memory driver's to answer.
   */
  override fetchGame(request: proto.FetchGameRequest): Observable<proto.FetchGameResponse> {
    const probe = this.probes().get(request.externalId);

    if (probe === undefined) {
      return super.fetchGame(request);
    }

    return defer(() =>
      of<proto.FetchGameResponse>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_RESULT,
        game,
        message: JSON.stringify(probe()),
      }),
    );
  }

  /**
   * A search whose query starts with the language probe's answers one game
   * titled with the search language this driver was sent, or `none` (#39).
   * Any other search is the in-memory driver's to answer.
   */
  override searchGames(request: proto.GatewaySearchRequest): Observable<proto.GatewaySearchResult> {
    if (!request.query.startsWith(build.languageProbeQuery)) {
      return super.searchGames(request);
    }

    return super
      .searchGames(request)
      .pipe(
        map((frame) =>
          frame.game ? { ...frame, game: { ...frame.game, title: request.searchLanguage ?? 'none' } } : frame,
        ),
      );
  }

  /** Each probe's external ID, and what its answer's message reports. */
  private probes(): ReadonlyMap<string, () => unknown> {
    return new Map<string, () => unknown>([
      [build.actorProbeExternalId, () => this.context.actor.current()],
      [build.secretProbeExternalId, () => ({ tokenSet: Object.hasOwn(this.context.secrets.current(), 'token') })],
      [build.processProbeExternalId, whereItRuns],
    ]);
  }
}

/** A plugin whose factory returns a driver factory that builds `driverOf(context)` each time. */
export function fixturePlugin(driverOf: (context: PluginContext) => DataGatewayDriver): PluginFactory {
  return (context) => {
    const driverFactory: DataGatewayDriverFactory = () => driverOf(context);

    return driverFactory;
  };
}
