import type { GatewayServiceClient } from '@boardgamesempire/proto-gateway';
import type { GatewayInboundEvent } from './types.js';

/**
 * The transport-agnostic port for game data gateways (#193, epic #192 D1/D2).
 *
 * Proto-first taken literally: the call surface IS the ts-proto
 * `GatewayServiceClient` interface generated from `bge.gateway.v1`, so the
 * in-process and remote adapters cannot drift from the wire contract — there
 * is exactly one type. Implementations:
 *
 *  - `RemoteGatewayDriver` (`@bge/gateway-registry`): proxies an external gRPC
 *    gateway service. Server-internal.
 *  - In-process `DataGateway` plugins (#59/#194): implement this interface
 *    directly. Third-party authors depend on this package.
 *  - `InMemoryGatewayDriver` (`@boardgamesempire/gateway-driver-contract-testing`):
 *    fixture-backed test double; also the reference for expected semantics.
 *
 * Semantics that implementations MUST honor (enforced by the shared contract
 * suite in `@boardgamesempire/gateway-driver-contract-testing`):
 *
 *  - `describe` declares the operations the driver serves, any subset of
 *    search, fetch, fetch expansions, fetch family games, the lists (languages, platforms,
 *    categories and mechanics), the upstream account lookup, product search, a
 *    game's products and product fetch, and a content format
 *    of plain text, HTML, BBCode or Markdown. The server calls only the
 *    operations declared, so one left out may answer UNIMPLEMENTED. Each run
 *    of the suite names the operations its driver serves: the suite checks
 *    that `describe` declares exactly those, and runs only their cases.
 *  - Streaming RPCs (`searchGames`, `fetchGames`, `fetchExpansions`,
 *    `fetchFamilyGames`, `searchProducts`, `fetchProductsForGame`) emit zero or more frames and terminate the stream.
 *    `searchGames`, `fetchExpansions` and `fetchFamilyGames` send RESULT
 *    frames, and all end with a SOURCE_DONE frame; an expansion list or a
 *    family's page that fails ends with an ERROR frame instead, and a
 *    throttled one is a lone RATE_LIMITED frame (#1778). `fetchFamilyGames`
 *    sends at most `limit` games from `offset`, and its SOURCE_DONE carries
 *    `total`, the number of games in the family, when the DataGateway knows
 *    it. Without a `total`, a page with no games says the family has ended,
 *    so a driver sends one only past the end. An offset past the end is no
 *    error (#1450). `fetchGames` sends one answer per external ID (below).
 *  - `searchProducts` and `fetchProductsForGame` send RESULT frames and end
 *    with SOURCE_DONE. A game's products that fail end with an ERROR frame
 *    instead, and throttled ones are a lone RATE_LIMITED frame, as an
 *    expansion list is. Each sends at most
 *    `limit` products of the `product_kinds` asked for, and an empty list of
 *    kinds narrows nothing. Of a search filter only platform types, game
 *    types, excluded game types and publish year apply to products, on
 *    declared axes. SOURCE_DONE carries `total`, counted before the kinds,
 *    when the driver knows it, and `filtered_after_paging` when the kinds
 *    were applied to a page already cut. A list sent with `total` has ended
 *    at `offset + limit >= total`, and until then a page may be short or
 *    empty. Without a `total`, a page with no products says the list has
 *    ended, so a driver sends one only past the end. One that may send an
 *    empty page sooner, as when it filters after paging, sends `total`
 *    (#1572). A list whose kinds rule out everything it could hold may end
 *    with a `total` of 0 without being asked for (#1580).
 *  - `fetchProduct` takes a product's external ID and sends every version it
 *    knows. An ID that names no product, a version's included, answers
 *    NOT_FOUND with no product, as `fetchGame` does for a game (#1572).
 *  - A clean "no such game" on `fetchGame` is a RESPONSE with `game` unset
 *    and status `RESULT_STATUS_NOT_FOUND`, and so is an external ID that
 *    can't name a game — never a thrown/errored Observable. Consumers rely on
 *    NOT_FOUND to tell a healthy miss from a failed call: auto-disable
 *    tracking exempts NOT_FOUND, and counts any other status with no game,
 *    such as ERROR, as a failed call (#970).
 *  - A throttled call, one whose upstream budget is spent, answers
 *    `RESULT_STATUS_RATE_LIMITED` with `retry_after_ms` and no game, in-band
 *    on a stream frame or a response, never as an errored Observable.
 *    Consumers never count it toward auto-disable (#925).
 *  - `fetchGames` answers each distinct external ID at most once, as
 *    `fetchGame` would, and every one unless a failure errors the stream; the
 *    answers already sent stand. It refuses more distinct IDs than the
 *    `fetch_games_max_ids` it declares with INVALID_ARGUMENT. `fetchEachGame`
 *    serves it one fetch at a time for an upstream with no batch call (#925).
 *  - `findUpstreamAccount` answers a found account RESULT with `account`, and
 *    an upstream with no account by that key NOT_FOUND with none, a response
 *    rather than an errored Observable. It looks up by username; by external
 *    ID where its upstream has an id it can look up by, and otherwise refuses
 *    that key with INVALID_ARGUMENT, as it refuses a request naming neither.
 *    `upstreamAccountKeyOf` reads the key (#1226).
 *  - `dispose()` releases transport resources and must be safe to call on an
 *    already-disposed driver.
 *
 * Also required, though the suite doesn't check it: every string a driver
 * sends is decoded Unicode text. The driver undoes its upstream's encoding,
 * such as HTML entities, before sending. Only free text may carry markup, in
 * the content format `describe` declares.
 */
export interface DataGatewayDriver extends GatewayServiceClient {
  /**
   * Releases any resources held by the driver (gRPC channels, timers, open
   * handles). In-process drivers with nothing to release implement a no-op.
   * Must not throw when called more than once.
   */
  dispose(): void | Promise<void>;

  /**
   * Reserved for inbound topic delivery (#196). Optional: drivers that
   * declare no topics omit it. The shape of {@link GatewayInboundEvent} is a
   * stub until #196 finalizes it — do not build on it outside that issue.
   */
  handleInbound?(event: GatewayInboundEvent): Promise<void>;
}
