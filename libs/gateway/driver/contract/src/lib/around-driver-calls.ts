import type { Observable } from 'rxjs';
import type { DataGatewayDriverOperation } from './data-gateway-driver-factory.js';
import type { DataGatewayDriver } from './data-gateway-driver.js';

/**
 * `driver` with every operation's call and subscription run through `around`.
 * `dispose` and `handleInbound` pass through.
 *
 * `around` gets the operation's name and a `call` that invokes the driver's
 * operation with its request, and the operation runs only when `around` runs
 * `call`, so `around` can set up whatever the call needs first: the
 * coordinator runs it inside the plugin's actor scope, and the gateway worker
 * runs a call made outside any actor scope as the system (#1083). The name is
 * for whatever is counted by operation: the coordinator counts each call a
 * plugin's driver serves (#67). The driver given is left untouched.
 */
export function aroundDriverCalls(
  driver: DataGatewayDriver,
  around: <T>(operation: DataGatewayDriverOperation, call: () => Observable<T>) => Observable<T>,
): DataGatewayDriver {
  // Spelled out per operation rather than looped over
  // DATA_GATEWAY_DRIVER_OPERATIONS: a loop can't keep each operation's
  // request and answer types without a cast, and a new RPC fails this
  // object's type until it is wrapped here too.
  const wrapped: DataGatewayDriver = {
    ping: (request) => around('ping', () => driver.ping(request)),
    check: (request) => around('check', () => driver.check(request)),
    describe: (request) => around('describe', () => driver.describe(request)),
    searchGames: (request) => around('searchGames', () => driver.searchGames(request)),
    fetchGame: (request) => around('fetchGame', () => driver.fetchGame(request)),
    fetchGames: (request) => around('fetchGames', () => driver.fetchGames(request)),
    fetchExpansions: (request) => around('fetchExpansions', () => driver.fetchExpansions(request)),
    fetchFamilyGames: (request) => around('fetchFamilyGames', () => driver.fetchFamilyGames(request)),
    listLanguages: (request) => around('listLanguages', () => driver.listLanguages(request)),
    listPlatforms: (request) => around('listPlatforms', () => driver.listPlatforms(request)),
    listCategories: (request) => around('listCategories', () => driver.listCategories(request)),
    listMechanics: (request) => around('listMechanics', () => driver.listMechanics(request)),
    findUpstreamAccount: (request) => around('findUpstreamAccount', () => driver.findUpstreamAccount(request)),
    searchProducts: (request) => around('searchProducts', () => driver.searchProducts(request)),
    fetchProductsForGame: (request) => around('fetchProductsForGame', () => driver.fetchProductsForGame(request)),
    fetchProduct: (request) => around('fetchProduct', () => driver.fetchProduct(request)),
    dispose: () => driver.dispose(),
  };

  if (driver.handleInbound) {
    wrapped.handleInbound = driver.handleInbound.bind(driver);
  }

  return wrapped;
}
