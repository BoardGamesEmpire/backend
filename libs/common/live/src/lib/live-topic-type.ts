import type { Actor } from '@bge/actor-context';
import type { CodedHttpException } from '@bge/i18n';
import { DiscoveryService } from '@nestjs/core';

/** Who subscribes: their actor and the session and user their socket belongs to (#1533). */
export interface LiveSubscriber {
  readonly actor: Actor;
  readonly sessionId: string;
  readonly userId: string;
}

/** Why a subscriber is refused: 'not-found' is the plain not-found answer, an exception is sent as it is (#1533). */
export type LiveRefusal = 'not-found' | CodedHttpException;

/** A live topic type's verdict on a subscriber: allowed with the state to send, or refused (#1533). */
export type LiveAuthorization<State> =
  { readonly allowed: true; readonly state: State } | { readonly allowed: false; readonly refusal: LiveRefusal };

/**
 * Whose access a domain event may have changed: one user on one live topic, everyone on it, or every live topic of
 * the type that one user follows (#1534).
 */
export interface LiveRecheckTarget {
  readonly topic?: string;
  readonly userId?: string;
}

/**
 * A domain event that may change a live topic type's `authorize` answer, and whom it affects (#1534).
 *
 * Whoever emits `event` evicts the affected users' cached permission graphs before emitting it, as
 * `EventAttendeeService` does for a removed attendee. A re-check reads its subscribers' permissions fresh, but a
 * subscribe or other frame that arrives after the re-check began reads the cache, and must find the changed
 * permissions there, not the ones the change replaced.
 */
export interface LiveTopicAffectedBy {
  readonly event: string;

  /** Never throws for a payload of `event`; may return [] (#1534). */
  targets(payload: unknown): readonly LiveRecheckTarget[];
}

/**
 * A signal one subscriber sent on a live topic they follow, such as that they are typing (#1549). `params` are the live
 * topic's, as the type parsed them.
 */
export interface LiveSignal<Params = unknown> {
  readonly name: string;
  readonly params: Params;
  readonly subscriber: LiveSubscriber;
}

/**
 * A live topic type's answer to a signal (#1549): send nothing, refuse it to its sender, or relay `data` as `frame` to
 * everyone else following the live topic.
 */
export type LiveSignalVerdict =
  | { readonly outcome: 'drop' }
  | { readonly outcome: 'refuse'; readonly refusal: LiveRefusal }
  | { readonly data: unknown; readonly frame: string; readonly outcome: 'relay' };

/**
 * The signals a live topic type takes (#1549). `decide` judges each one as the sender, as `authorize` judges a
 * subscribe: that the socket follows the live topic says only that it could when it subscribed.
 */
export interface LiveTopicSignals<Params = unknown> {
  decide(signal: LiveSignal<Params>): Promise<LiveSignalVerdict>;

  /** The names it takes; a signal of any other name is refused (#1549). */
  readonly names: readonly string[];
}

/**
 * One kind of live topic, such as an event chat. It parses the live topic
 * strings it owns and decides, as the subscriber, whether they may follow one
 * (#1533).
 */
export interface LiveTopicType<Params = unknown, State = unknown> {
  /** The domain events that may change `authorize`'s answer, each naming whom it affects (#1534). */
  readonly affectedBy: readonly LiveTopicAffectedBy[];

  authorize(subscriber: LiveSubscriber, params: Params): Promise<LiveAuthorization<State>>;

  /** Unique across registered types; boot refuses a duplicate. */
  readonly name: string;

  /** Params when `topic` is this type's, else null. Never throws. */
  parse(topic: string): Params | null;

  /** The signals it takes; a type without any takes no signal (#1549). */
  readonly signals?: LiveTopicSignals<Params>;
}

/**
 * Marks a provider as a live topic type, so the live namespace finds it at boot by discovery (#1533).
 * Nest's discovery metadata is inherited, so providing a subclass of a registered type registers the subclass too,
 * and a live topic type must be a singleton (default-scoped) provider.
 */
export const RegisterLiveTopicType = DiscoveryService.createDecorator<void>();
