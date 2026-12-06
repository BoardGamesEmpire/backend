import type { DataGatewayDriverFactory } from '@boardgamesempire/gateway-driver-contract';
import { InMemoryGatewayDriver } from '@boardgamesempire/gateway-driver-contract-testing';
import type { PluginContext, PluginFactory } from '@boardgamesempire/plugin-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import type { Observable } from 'rxjs';
import { defer, map, of } from 'rxjs';
import type { FixtureBuild } from '../../../support/fixture-build.js';

/**
 * The e2e suite's data-gateway plugin (#1083): the contract's in-memory
 * driver over one game and one upstream account, declaring Search, Fetch,
 * FetchGames and FindUpstreamAccount. The suite
 * bundles it with esbuild, places it under a plugins root as an install
 * would, and has the built coordinator load it.
 *
 * `__FIXTURE_BUILD__` is defined at bundle time (`placeFixturePlugin`), so
 * two bundles of this file can be two versions of the plugin.
 */
declare const __FIXTURE_BUILD__: FixtureBuild;

const build = __FIXTURE_BUILD__;

const game: proto.GameData = {
  externalId: build.game.externalId,
  title: build.game.title,
  contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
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
  baseGameExternalIds: [],
  availablePlatforms: [],
  availableReleases: [],
  crossReferences: [],
};

class FixtureDriver extends InMemoryGatewayDriver {
  constructor(private readonly context: PluginContext) {
    super({
      gatewayName: context.slug,
      capabilities: [
        proto.Capability.CAPABILITY_SEARCH,
        proto.Capability.CAPABILITY_FETCH,
        proto.Capability.CAPABILITY_FETCH_GAMES,
        proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT,
      ],
      fetchGamesMaxIds: build.fetchGamesMaxIds,
      searchResults: [searchResult],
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
   * do its work: the actor this code runs as, or whether the server secret
   * `token` is set (#581), never its value. Any other ID is the in-memory
   * driver's to answer.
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

  /** Each probe's external ID, and what its answer's message reports. */
  private probes(): ReadonlyMap<string, () => unknown> {
    return new Map<string, () => unknown>([
      [build.actorProbeExternalId, () => this.context.actor.current()],
      [build.secretProbeExternalId, () => ({ tokenSet: Object.hasOwn(this.context.secrets.current(), 'token') })],
    ]);
  }
}

const plugin: PluginFactory = (context) => {
  const driverFactory: DataGatewayDriverFactory = () => new FixtureDriver(context);

  return driverFactory;
};

export default plugin;
