import type { Observable } from 'rxjs';
import { defer, of } from 'rxjs';
import { share, tap } from 'rxjs/operators';
import type { BggFamilyId, BggThingId } from './types';

/** How many games' lists are kept, and for how long. A large line lists over a thousand ids (#1576). */
const MAX_GAMES = 50;
const TTL_MS = 5 * 60_000;

interface Entry {
  expiresAt: number;
  ids$: Observable<BggThingId[] | undefined>;
}

/**
 * The ids of a game's products, so paging the list asks BGG for the game once:
 * an RPG line's things (#1576) or a board game's accessories (#1580). Callers
 * at once share one load. A failed load, and a game BGG doesn't have, aren't
 * kept.
 */
export class ProductIdsCache {
  private readonly entries = new Map<BggFamilyId | BggThingId, Entry>();

  get(
    gameId: BggFamilyId | BggThingId,
    load: () => Observable<BggThingId[] | undefined>,
  ): Observable<BggThingId[] | undefined> {
    return defer(() => {
      const cached = this.entries.get(gameId);

      if (cached && cached.expiresAt > Date.now()) {
        return cached.ids$;
      }

      const forget = () => {
        if (this.entries.get(gameId) === entry) {
          this.entries.delete(gameId);
        }
      };

      const entry: Entry = {
        expiresAt: Date.now() + TTL_MS,
        // Shared, so a load nothing waits for any more stops (#1082), and
        // replaced by its answer once it has one.
        ids$: defer(load).pipe(
          tap({
            next: (ids) => {
              if (ids === undefined) {
                forget();
              } else {
                entry.ids$ = of(ids);
              }
            },
            error: forget,
          }),
          share(),
        ),
      };

      // Deleted first, so a reload is the newest entry, not the oldest.
      this.entries.delete(gameId);
      this.entries.set(gameId, entry);

      const [oldest] = this.entries.keys();

      if (this.entries.size > MAX_GAMES && oldest !== undefined) {
        this.entries.delete(oldest);
      }

      return entry.ids$;
    });
  }
}
