import type * as proto from '@boardgamesempire/proto-gateway';
import type { Observable } from 'rxjs';
import { defer } from 'rxjs';
import { build, FixtureDriver, fixturePlugin } from './fixture-driver.js';

/** One of the objects the hoard grows by: plain JavaScript, so it lives on V8's heap. */
interface Hoarded {
  readonly index: number;
  readonly label: string;
}

/**
 * A data-gateway plugin that exhausts its heap when asked to (#197): a fetch
 * of the build's `hoardExternalId` grows an array of plain JavaScript objects
 * and never lets one go. They live on V8's heap, so the heap cap the server
 * starts the process with (`--max-old-space-size`) is what stops it, by
 * ending the process. Every other call is the fixture driver's.
 *
 * Only a plugin that runs in a separate process may be placed with this
 * entry: in the coordinator's own process, it would exhaust the coordinator's
 * heap.
 */
class ExhaustMemoryDriver extends FixtureDriver {
  override fetchGame(request: proto.FetchGameRequest): Observable<proto.FetchGameResponse> {
    if (request.externalId !== build.hoardExternalId) {
      return super.fetchGame(request);
    }

    return defer(() => {
      const hoard: Hoarded[] = [];

      for (;;) {
        hoard.push({ index: hoard.length, label: `hoarded ${hoard.length}` });
      }
    });
  }
}

export default fixturePlugin((context) => new ExhaustMemoryDriver(context));
