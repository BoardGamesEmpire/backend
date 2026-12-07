import { MutationEvent } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import { ResourceType } from '@bge/database';
// Type-only, so the service's runtime import of these events makes no cycle.
import type { STORE_SELECT } from './store.service';

/**
 * Domain mutation events for stores (#933), one for each server admin write.
 *
 * Payloads carry ROW STATE only; the acting server admin, source, and
 * correlationId live in CLS and are read at handle time by
 * `AuditPersistenceListener`, never on the payload. Every event is audited by
 * default.
 */

/**
 * A store as its mutation events carry it: what every reader sees of it. The
 * fixed key a seeded store carries stays out, as it does on the wire, and the
 * audit row's own times cover `createdAt` and `updatedAt`. It is the row
 * `STORE_SELECT` reads, so the fields are named in one place.
 */
export type StoreSnapshot = Prisma.StoreGetPayload<{ select: typeof STORE_SELECT }>;

/**
 * EventEmitter2 names for stores: the INTERNAL domain-event names (audit and
 * in-process listeners), not webhook wire names.
 */
export enum StoreEvents {
  Created = 'store.created',
  Updated = 'store.updated',
  Retired = 'store.retired',
  Restored = 'store.restored',
}

/** Emitted once, after the insert, when a server admin adds a store. */
export class StoreCreatedEvent extends MutationEvent<StoreSnapshot> {
  static readonly eventName = StoreEvents.Created;
  declare readonly before: null;
  declare readonly after: StoreSnapshot;
  readonly subject = ResourceType.Store;
  readonly subjectId: string;

  constructor(after: StoreSnapshot, initiatedAt: Date) {
    super(null, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * A change to a store that keeps it: both states are carried, so the audit
 * row records an update.
 */
abstract class StoreChangedEvent extends MutationEvent<StoreSnapshot> {
  declare readonly before: StoreSnapshot;
  declare readonly after: StoreSnapshot;
  readonly subject = ResourceType.Store;
  readonly subjectId: string;

  constructor(before: StoreSnapshot, after: StoreSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * Emitted once, after commit, when a server admin renames a store or changes
 * its site address. An edit that leaves both as they were emits nothing.
 */
export class StoreUpdatedEvent extends StoreChangedEvent {
  static readonly eventName = StoreEvents.Updated;
}

/**
 * Emitted once, after commit, when a server admin retires a store, so it
 * can't be newly chosen for a copy. Retiring a retired store emits nothing.
 */
export class StoreRetiredEvent extends StoreChangedEvent {
  static readonly eventName = StoreEvents.Retired;
}

/**
 * Emitted once, after commit, when a server admin brings a retired store
 * back, so it can be chosen again. Bringing back a store that isn't retired
 * emits nothing.
 */
export class StoreRestoredEvent extends StoreChangedEvent {
  static readonly eventName = StoreEvents.Restored;
}
