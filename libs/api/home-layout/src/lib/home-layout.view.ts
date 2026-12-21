import type { HomeLayoutEntry } from './home-layout-entries';

/** A home layout as it is stored: a user's own or the default (#1830). */
export interface StoredLayout {
  readonly entries: HomeLayoutEntry[];
  readonly id: string;
  readonly updatedAt: Date;
  readonly version: number;
}

/**
 * Wraps a home section's `settings` so `I18nResponseInterceptor` skips it
 * (#1830): the interceptor descends only plain objects and arrays, so arbitrary
 * JSON settings shaped like `{ __i18nMessage: true, key: '...' }` pass through
 * unchanged and serialize to their original object via `toJSON`.
 */
export class OpaqueJson {
  constructor(private readonly value: Record<string, unknown>) {}

  toJSON(): Record<string, unknown> {
    return this.value;
  }
}

/** One entry of a home layout as the API returns it (#1830). `settings` serializes to the object that was saved. */
export interface HomeLayoutEntryView {
  readonly hidden: boolean;
  readonly id: string;
  readonly settings?: OpaqueJson;
}

/**
 * A home layout as the API returns it (#1830). `version` is what a client
 * sends back as `baseVersion` when it next writes this layout.
 */
export interface HomeLayoutView {
  readonly entries: HomeLayoutEntryView[];
  readonly updatedAt: string;
  readonly version: number;
}

function viewOfEntry({ hidden, id, settings }: HomeLayoutEntry): HomeLayoutEntryView {
  return settings === undefined ? { hidden, id } : { hidden, id, settings: new OpaqueJson(settings) };
}

/** The view of a stored layout, as the routes answer with it (#1830). */
export function viewOfLayout(stored: StoredLayout): HomeLayoutView {
  return {
    entries: stored.entries.map(viewOfEntry),
    updatedAt: stored.updatedAt.toISOString(),
    version: stored.version,
  };
}

/** The view of a stored layout, or null when there is none (#1830). */
export function toHomeLayoutView(stored: StoredLayout | null): HomeLayoutView | null {
  return stored === null ? null : viewOfLayout(stored);
}
