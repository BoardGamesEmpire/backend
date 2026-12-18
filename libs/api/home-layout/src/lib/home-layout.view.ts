import type { HomeLayoutEntry } from './home-layout-entries';

/** A home layout as it is stored: a user's own or the default (#1830). */
export interface StoredLayout {
  readonly entries: HomeLayoutEntry[];
  readonly id: string;
  readonly updatedAt: Date;
  readonly version: number;
}

/**
 * A home layout as the API returns it (#1830). `version` is what a client
 * sends back as `baseVersion` when it next writes this layout.
 */
export interface HomeLayoutView {
  readonly entries: HomeLayoutEntry[];
  readonly updatedAt: string;
  readonly version: number;
}

/** The view of a stored layout, as the routes answer with it (#1830). */
export function viewOfLayout(stored: StoredLayout): HomeLayoutView {
  return { entries: stored.entries, updatedAt: stored.updatedAt.toISOString(), version: stored.version };
}

/** The view of a stored layout, or null when there is none (#1830). */
export function toHomeLayoutView(stored: StoredLayout | null): HomeLayoutView | null {
  return stored === null ? null : viewOfLayout(stored);
}
