import type * as proto from '@boardgamesempire/proto-gateway';
import type { Observable } from 'rxjs';
import { defer } from 'rxjs';
import { build, FixtureDriver, fixturePlugin } from './fixture-driver.js';

/**
 * A data-gateway plugin that blocks its event loop when asked to (#197): a
 * fetch of the build's `hangExternalId` waits on a lock nothing ever
 * releases, so the process answers nothing, a ping included, until it is
 * killed. Every other call is the fixture driver's.
 *
 * Only a plugin that runs in a separate process may be placed with this
 * entry: in the coordinator's own process, it would block the coordinator.
 */
class HangOnFetchDriver extends FixtureDriver {
  override fetchGame(request: proto.FetchGameRequest): Observable<proto.FetchGameResponse> {
    if (request.externalId !== build.hangExternalId) {
      return super.fetchGame(request);
    }

    return defer(() => {
      // Waits on a value no other thread can change: the thread blocks for good.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), 0, 0);

      throw new Error('The fixture plugin stopped blocking, which it never should (#197)');
    });
  }
}

export default fixturePlugin((context) => new HangOnFetchDriver(context));
