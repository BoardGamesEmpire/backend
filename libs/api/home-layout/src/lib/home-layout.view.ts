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

/**
 * Wraps a section's `settings` so `I18nResponseInterceptor` skips it (#1830):
 * the interceptor descends only plain objects and arrays, so arbitrary JSON
 * settings shaped like `{ __i18nMessage: true, key: '...' }` pass through
 * unchanged and serialize to their original object via `toJSON`.
 */
class OpaqueJson {
  constructor(private readonly value: Record<string, unknown>) {}

  toJSON(): Record<string, unknown> {
    return this.value;
  }
}

function viewOfEntry(entry: HomeLayoutEntry): HomeLayoutEntry {
  if (entry.settings === undefined) {
    return entry;
  }

  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- OpaqueJson serializes to this exact shape via toJSON()
  return { ...entry, settings: new OpaqueJson(entry.settings) as unknown as Record<string, unknown> };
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
