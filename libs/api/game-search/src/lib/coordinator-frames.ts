import type { Observable } from 'rxjs';
import { defer, EMPTY, timer } from 'rxjs';
import { catchError, map, takeUntil, tap, toArray } from 'rxjs/operators';

/** What a search of the DataGateways sent by its deadline, and whether the coordinator failed it. */
export interface CoordinatorFrames<T> {
  failed: boolean;
  frames: T[];
}

/**
 * A coordinator search's frames up to its deadline, kept even when the call
 * then fails. The search `failed` when the call did, when the coordinator
 * refused it, which it says in a frame naming no DataGateway, or when the
 * deadline cut it short, whatever came first. Only the coordinator knows which
 * DataGateways a search that names none asked, so one that sent nothing can't
 * be listed, and the rows alone would read as every DataGateway's answer
 * (#1574).
 */
export function framesByDeadline<T extends { gatewayId: string }>(
  call$: Observable<T>,
  deadlineMs: number,
  onError: (err: unknown) => void,
): Observable<CoordinatorFrames<T>> {
  return defer(() => {
    let errored = false;
    let ended = false;

    return call$.pipe(
      catchError((err) => {
        errored = true;
        onError(err);
        return EMPTY;
      }),
      tap({ complete: () => (ended = true) }),
      takeUntil(timer(deadlineMs)),
      toArray(),
      map((frames) => ({
        frames,
        failed: errored || !ended || frames.some(({ gatewayId }) => !gatewayId),
      })),
    );
  });
}
