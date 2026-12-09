import type * as proto from '@boardgamesempire/proto-gateway';
import type { Observable } from 'rxjs';
import { defer, NEVER } from 'rxjs';
import { build, FixtureDriver, fixturePlugin } from './fixture-driver.js';

/**
 * A data-gateway plugin that crashes its own process when asked to (#197): a
 * search whose query starts with the build's `crashQuery` throws from a timer,
 * where nothing of the plugin's catches it, so the error is uncaught and
 * ends the process. Every other call is the fixture driver's.
 *
 * Only a plugin that runs in a separate process may be placed with this
 * entry: in the coordinator's own process, the crash would end the
 * coordinator.
 */
class CrashOnSearchDriver extends FixtureDriver {
  override searchGames(request: proto.GatewaySearchRequest): Observable<proto.GatewaySearchResult> {
    if (!request.query.startsWith(build.crashQuery)) {
      return super.searchGames(request);
    }

    return defer(() => {
      setImmediate(() => {
        throw new Error('The fixture plugin crashes its process, as the search asked it to (#197)');
      });

      return NEVER;
    });
  }
}

export default fixturePlugin((context) => new CrashOnSearchDriver(context));
