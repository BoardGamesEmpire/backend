import { Logger } from '@nestjs/common';
import type { TryError } from '@status/try';
import { asIs, CatchError } from '@status/try';
import { logFailure } from './log-failure';

/**
 * What a method must be for {@link LogsFailure}: one that resolves to nothing,
 * since a failure resolves to `undefined`, and that takes at least the
 * arguments `describe` reads. Anything else makes this `never`, which refuses
 * the decorator at compile time.
 */
type LogsFailureOf<Args extends unknown[], Method> = Method extends (...args: infer Taken) => Promise<void>
  ? Taken extends [...Args, ...unknown[]]
    ? unknown
    : never
  : never;

/**
 * Makes a method log its failure and resolve, rather than throw (#2081). It is
 * for work whose failure must not reach whatever started it, such as a
 * notification listener's: the notification is lost, and the change it reports
 * stands.
 *
 * `describe` says what failed, from the method's own arguments. The line and
 * the stack are {@link logFailure}'s, logged under the name of the instance's
 * class.
 *
 * ```ts
 * @OnEvent(FriendshipEvents.Requested, { async: true })
 * @LogsFailure(({ after }: FriendRequestedEvent) => `Failed to notify on FriendRequested friendshipId=${after.id}`)
 * async onRequested(event: FriendRequestedEvent): Promise<void> {
 * ```
 *
 * It covers the whole method, from its first line. `describe` is not covered:
 * it runs while the failure is handled, and what it throws reaches the caller,
 * so keep it to reading ids. A method that has to log something it worked out,
 * or that carries on after a failure, keeps its own `try`/`catch`.
 */
export function LogsFailure<Args extends unknown[]>(describe: (...args: Args) => string) {
  const catchError = CatchError({
    // A bare `undefined` would count as unset and resolve to `null`.
    returnOnError: asIs(undefined),
    runOnError: ({ arguments: args, error, instance }: TryError<Args>) => {
      logFailure(new Logger(instance.constructor.name), describe(...args), error);
    },
  });

  return <Method>(
    target: object,
    property: PropertyKey,
    descriptor: LogsFailureOf<Args, Method> & TypedPropertyDescriptor<Method>,
  ): PropertyDescriptor =>
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- `CatchError` matches the arguments again, which the compiler can't work out for a `Method` still generic here; `LogsFailureOf` has matched them (#1321)
    catchError(target, property, descriptor as never);
}
