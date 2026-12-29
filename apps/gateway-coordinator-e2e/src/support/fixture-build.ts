/**
 * What one build of the fixture plugin is made with (#1083). The fixture
 * reads it from `__FIXTURE_BUILD__`, which `placeFixturePlugin` defines when
 * it bundles the plugin, so a spec states what a build answers with and then
 * asserts that the coordinator relays exactly that. Two builds that differ
 * here are two versions of the plugin.
 */
export interface FixtureBuild {
  /**
   * FetchGame of this external ID answers with the actor the plugin's code
   * ran as, as JSON in the answer's `message`.
   */
  readonly actorProbeExternalId: string;

  /**
   * A search whose query starts with this crashes the process of the
   * `crash-on-search` entry (#197).
   */
  readonly crashQuery: string;

  /**
   * The batch limit it declares for FetchGames: an interview answer, which
   * tells one build's answers from another's on the DataGateway's row.
   */
  readonly fetchGamesMaxIds: number;

  /** The one game its search returns and its fetch finds. */
  readonly game: {
    readonly externalId: string;
    readonly title: string;
  };

  /**
   * FetchGame of this external ID blocks the event loop of the
   * `hang-on-fetch` entry for good (#197).
   */
  readonly hangExternalId: string;

  /**
   * FetchGame of this external ID exhausts the heap of the `exhaust-memory`
   * entry (#197).
   */
  readonly hoardExternalId: string;

  /**
   * A search whose query starts with this answers one game, titled with the
   * search language the driver was sent, or `none` (#39).
   */
  readonly languageProbeQuery: string;

  /**
   * FetchGame of this external ID answers with the process the plugin's code
   * runs in, as JSON in the answer's `message`: its pid, its parent's pid,
   * and whether Node lets it open network connections (#197).
   */
  readonly processProbeExternalId: string;

  /** The one product its SearchProducts finds (#1574). */
  readonly product: {
    readonly externalId: string;
    readonly title: string;
  };

  /**
   * FetchGame of this external ID answers whether the plugin's server secret
   * named `token` is set, as `{ "tokenSet": boolean }` in the answer's
   * `message`: a yes or no, never the value (#581).
   */
  readonly secretProbeExternalId: string;

  /** The one upstream account its FindUpstreamAccount finds, by this username (#1226). */
  readonly upstreamAccount: {
    readonly displayName: string;
    readonly externalId: string;
    readonly profileUrl: string;
    readonly username: string;
  };

  /** The version its manifest names, and its driver reports on Ping. */
  readonly version: string;
}

/** The build a spec places unless it is telling two builds apart. */
export const FIRST_BUILD: FixtureBuild = {
  version: '1.0.0',
  game: { externalId: 'fixture-game', title: 'Fixture Game, first build' },
  fetchGamesMaxIds: 50,
  product: { externalId: 'fixture-product', title: 'Fixture Product, first build' },
  actorProbeExternalId: 'who-is-acting',
  secretProbeExternalId: 'is-the-token-set',
  processProbeExternalId: 'where-does-it-run',
  crashQuery: 'crash the process',
  hangExternalId: 'block-the-event-loop',
  hoardExternalId: 'exhaust-the-heap',
  languageProbeQuery: 'which language',
  upstreamAccount: {
    username: 'fixture-user',
    externalId: 'Fixture-User',
    displayName: 'Fixture User',
    profileUrl: 'https://upstream.example/user/Fixture-User',
  },
};
