import { Action, DatabaseService, ResourceType } from '@bge/database';
import { AbilityService } from '@bge/permissions';
import { Injectable } from '@nestjs/common';
import { DefaultHomeLayoutService } from './default-home-layout.service';
import type { HomeLayoutEntry } from './home-layout-entries';
import { LAYOUT_SELECT, nextLayoutVersion, toJsonEntries, toStoredLayout } from './home-layout.rows';
import type { StoredLayout } from './home-layout.view';
import type { VersionedLayoutOps } from './versioned-layout-write';
import { removeLayout, replaceLayout } from './versioned-layout-write';

/** A caller's own home layout and the default it follows without one. */
export interface OwnHomeLayout {
  readonly default: StoredLayout | null;
  readonly layout: StoredLayout | null;
}

/**
 * The caller's own home layout (#1830). Without one they follow the default
 * home layout, and removing theirs goes back to it.
 *
 * Every query names the caller's user id itself, beside the ability's
 * conditions. Prisma drops a deny-all `OR: []` nested inside `AND`, so the
 * conditions alone could not be trusted to keep a write to the caller's own
 * row.
 */
@Injectable()
export class UserHomeLayoutService {
  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
    private readonly defaults: DefaultHomeLayoutService,
  ) {}

  /** The caller's own home layout, or null when they follow the default, and the default itself. */
  async getOwn(): Promise<OwnHomeLayout> {
    const [row, defaultLayout] = await Promise.all([
      this.db.userHomeLayout.findUnique({
        select: LAYOUT_SELECT,
        where: { AND: this.conditions(Action.read), userId: this.abilityService.getActingUserId() },
      }),
      this.defaults.read(),
    ]);

    return { default: defaultLayout, layout: row ? toStoredLayout(row) : null };
  }

  /** Goes back to the default home layout, written from the copy at `baseVersion`. */
  async removeOwn(baseVersion: number): Promise<void> {
    await removeLayout(this.opsFor(this.abilityService.getActingUserId(), Action.delete), baseVersion);
  }

  /** Replaces the caller's own home layout, written from the copy at `baseVersion` (null for none). */
  async replaceOwn(entries: HomeLayoutEntry[], baseVersion: number | null): Promise<StoredLayout> {
    const { layout } = await replaceLayout(
      this.opsFor(this.abilityService.getActingUserId(), Action.update),
      entries,
      baseVersion,
    );

    return layout;
  }

  private conditions(action: Action) {
    // eslint-disable-next-line no-restricted-syntax -- reads and writes of the caller's one row, keyed by their user id; never a collection read
    return this.abilityService.getCurrentResourceConditions(ResourceType.UserHomeLayout, action);
  }

  /** The caller's row's reads and conditional writes, for a `replaceLayout` (update) or a `removeLayout` (delete). */
  private opsFor(userId: string, write: typeof Action.delete | typeof Action.update): VersionedLayoutOps {
    return {
      create: async (entries) => {
        const jsonEntries = toJsonEntries(entries);
        const prospective = { entries: jsonEntries, userId };
        this.abilityService.assertCurrentActorCan(Action.update, ResourceType.UserHomeLayout, prospective);
        this.abilityService.assertCurrentActorCan(Action.read, ResourceType.UserHomeLayout, prospective);

        return toStoredLayout(
          await this.db.userHomeLayout.create({
            data: { entries: jsonEntries, userId, version: await nextLayoutVersion(this.db) },
            select: LAYOUT_SELECT,
          }),
        );
      },
      deleteIf: async (baseVersion) =>
        (
          await this.db.userHomeLayout.deleteMany({
            where: { AND: this.conditions(Action.delete), userId, version: baseVersion },
          })
        ).count === 1,
      // Finds the row whatever the permission conditions say, then asserts them.
      // Found under the conditions, a layout they exclude would pass for no
      // layout, and a removal would answer as done with it still stored.
      read: async () => {
        const row = await this.db.userHomeLayout.findUnique({ select: LAYOUT_SELECT, where: { userId } });
        if (!row) {
          return null;
        }

        const stored = { ...row, userId };
        this.abilityService.assertCurrentActorCan(Action.read, ResourceType.UserHomeLayout, stored);
        this.abilityService.assertCurrentActorCan(write, ResourceType.UserHomeLayout, stored);

        return toStoredLayout(row);
      },
      updateIf: async (baseVersion, entries) => {
        const [row] = await this.db.userHomeLayout.updateManyAndReturn({
          data: { entries: toJsonEntries(entries), version: await nextLayoutVersion(this.db) },
          select: LAYOUT_SELECT,

          where: { AND: this.conditions(Action.update), userId, version: baseVersion },
        });

        return row ? toStoredLayout(row) : null;
      },
    };
  }
}
