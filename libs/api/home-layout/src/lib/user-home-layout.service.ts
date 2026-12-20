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
    const [layout, defaultLayout] = await Promise.all([
      this.opsFor(this.abilityService.getActingUserId()).read(),
      this.defaults.read(),
    ]);

    return { default: defaultLayout, layout };
  }

  /** Goes back to the default home layout, written from the copy at `baseVersion`. */
  async removeOwn(baseVersion: number): Promise<void> {
    await removeLayout(this.opsFor(this.abilityService.getActingUserId()), baseVersion);
  }

  /** Replaces the caller's own home layout, written from the copy at `baseVersion` (null for none). */
  async replaceOwn(entries: HomeLayoutEntry[], baseVersion: number | null): Promise<StoredLayout> {
    const { layout } = await replaceLayout(this.opsFor(this.abilityService.getActingUserId()), entries, baseVersion);

    return layout;
  }

  /** The caller's row's reads and conditional writes, for `replaceLayout` and `removeLayout`. */
  private opsFor(userId: string): VersionedLayoutOps {
    const conditions = (action: Action) =>
      // eslint-disable-next-line no-restricted-syntax -- reads and writes of the caller's one row, keyed by their user id; never a collection read
      this.abilityService.getCurrentResourceConditions(ResourceType.UserHomeLayout, action);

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
            where: { AND: conditions(Action.delete), userId, version: baseVersion },
          })
        ).count === 1,
      read: async () => {
        const row = await this.db.userHomeLayout.findUnique({
          select: LAYOUT_SELECT,

          where: { AND: conditions(Action.read), userId },
        });

        return row ? toStoredLayout(row) : null;
      },
      updateIf: async (baseVersion, entries) => {
        const [row] = await this.db.userHomeLayout.updateManyAndReturn({
          data: { entries: toJsonEntries(entries), version: await nextLayoutVersion(this.db) },
          select: LAYOUT_SELECT,

          where: { AND: conditions(Action.update), userId, version: baseVersion },
        });

        return row ? toStoredLayout(row) : null;
      },
    };
  }
}
