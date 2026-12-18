import { MutationEvent } from '@bge/actor-context';
import { ResourceType } from '@bge/database';
import type { StoredLayout } from './home-layout.view';

/**
 * Domain mutation events for the default home layout (#1830). A user's own
 * home layout emits none: it is their own setting, as a profile edit is.
 *
 * Payloads carry ROW STATE only; the acting server admin, source, and
 * correlationId live in CLS and are read at handle time by
 * `AuditPersistenceListener`, never on the payload. Both events are audited by
 * default.
 */

/** The default home layout as its mutation events carry it: every column but `singleton` and `createdAt`. */
export type DefaultHomeLayoutSnapshot = StoredLayout;

/**
 * EventEmitter2 names for the default home layout: the INTERNAL domain-event
 * names (audit and in-process listeners), not webhook wire names.
 */
export enum DefaultHomeLayoutEvents {
  Removed = 'default_home_layout.removed',
  Replaced = 'default_home_layout.replaced',
}

/**
 * Emitted once, after the write, when a server admin saves the default home
 * layout. `before` is the layout it replaced, or null when there was none, so
 * the first save audits as a create and every later one as an update. A save
 * that changes nothing emits nothing.
 */
export class DefaultHomeLayoutReplacedEvent extends MutationEvent<DefaultHomeLayoutSnapshot> {
  static readonly eventName = DefaultHomeLayoutEvents.Replaced;
  declare readonly after: DefaultHomeLayoutSnapshot;
  declare readonly before: DefaultHomeLayoutSnapshot | null;
  readonly subject = ResourceType.DefaultHomeLayout;
  readonly subjectId: string;

  constructor(before: DefaultHomeLayoutSnapshot | null, after: DefaultHomeLayoutSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * Emitted once, after the delete, when a server admin removes the default
 * home layout, so clients go back to the app's built-in order.
 */
export class DefaultHomeLayoutRemovedEvent extends MutationEvent<DefaultHomeLayoutSnapshot> {
  static readonly eventName = DefaultHomeLayoutEvents.Removed;
  declare readonly after: null;
  declare readonly before: DefaultHomeLayoutSnapshot;
  readonly subject = ResourceType.DefaultHomeLayout;
  readonly subjectId: string;

  constructor(before: DefaultHomeLayoutSnapshot, initiatedAt: Date) {
    super(before, null, initiatedAt);
    this.subjectId = before.id;
  }
}
