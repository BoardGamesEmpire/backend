import { Action, DatabaseService, ResourceType } from '@bge/database';
import { AbilityService } from '@bge/permissions';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { HomeLayoutEntry } from './home-layout-entries';
import { DefaultHomeLayoutRemovedEvent, DefaultHomeLayoutReplacedEvent } from './home-layout.events';
import { LAYOUT_SELECT, nextLayoutVersion, toJsonEntries, toStoredLayout } from './home-layout.rows';
import type { StoredLayout } from './home-layout.view';
import type { VersionedLayoutOps } from './versioned-layout-write';
import { removeLayout, replaceLayout } from './versioned-layout-write';

/** The default home layout's one row is the one with `singleton` true. */
const SINGLETON = { singleton: true } as const;

/**
 * The default home layout (#1830): the home page a server admin designs for
 * users who haven't chosen their own. Without one, clients use the app's built-in
 * order. Every change is audited through its mutation event.
 */
@Injectable()
export class DefaultHomeLayoutService {
  /** The row's reads and conditional writes, for `replaceLayout` and `removeLayout`. */
  private readonly ops: VersionedLayoutOps = {
    create: async (entries) => {
      const jsonEntries = toJsonEntries(entries);
      this.abilityService.assertCurrentActorCan(Action.manage, ResourceType.DefaultHomeLayout, {
        entries: jsonEntries,
        singleton: true,
      });

      return toStoredLayout(
        await this.db.defaultHomeLayout.create({
          data: { entries: jsonEntries, version: await nextLayoutVersion(this.db) },
          select: LAYOUT_SELECT,
        }),
      );
    },
    deleteIf: async (baseVersion) =>
      (
        await this.db.defaultHomeLayout.deleteMany({
          where: { AND: this.manageConditions(), ...SINGLETON, version: baseVersion },
        })
      ).count === 1,
    // The write path's read: unlike the public `read()`, it asserts the caller can manage the row.
    read: async () => {
      const row = await this.read();
      if (row) {
        this.assertCanManageRow(row);
      }

      return row;
    },
    updateIf: async (baseVersion, entries) => {
      const [row] = await this.db.defaultHomeLayout.updateManyAndReturn({
        data: { entries: toJsonEntries(entries), version: await nextLayoutVersion(this.db) },
        select: LAYOUT_SELECT,
        where: { AND: this.manageConditions(), ...SINGLETON, version: baseVersion },
      });

      return row ? toStoredLayout(row) : null;
    },
  };

  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  private assertCanManageRow(row: StoredLayout): void {
    this.abilityService.assertCurrentActorCan(Action.manage, ResourceType.DefaultHomeLayout, {
      entries: toJsonEntries(row.entries),
      id: row.id,
      singleton: true,
      updatedAt: row.updatedAt,
      version: row.version,
    });
  }

  private manageConditions() {
    // eslint-disable-next-line no-restricted-syntax -- writes of the single server default row, never a collection read
    return this.abilityService.getCurrentResourceConditions(ResourceType.DefaultHomeLayout, Action.manage);
  }

  /**
   * The default home layout, or null when no server admin has designed one.
   * Checks no permission: any signed-in user may read it, an anonymous user
   * included, since it is the only layout their home page can have (#1830).
   */
  async read(): Promise<StoredLayout | null> {
    const row = await this.db.defaultHomeLayout.findUnique({ select: LAYOUT_SELECT, where: SINGLETON });

    return row ? toStoredLayout(row) : null;
  }

  /** Removes the default home layout, written from the copy at `baseVersion`, so clients use their built-in order. */
  async remove(baseVersion: number): Promise<void> {
    const initiatedAt = new Date();
    const { removed } = await removeLayout(this.ops, baseVersion);

    if (removed) {
      this.eventEmitter.emit(
        DefaultHomeLayoutRemovedEvent.eventName,
        new DefaultHomeLayoutRemovedEvent(removed, initiatedAt),
      );
    }
  }

  /** Replaces the default home layout, written from the copy at `baseVersion` (null for none). */
  async replace(entries: HomeLayoutEntry[], baseVersion: number | null): Promise<StoredLayout> {
    const initiatedAt = new Date();
    const { before, layout, written } = await replaceLayout(this.ops, entries, baseVersion);

    if (written) {
      this.eventEmitter.emit(
        DefaultHomeLayoutReplacedEvent.eventName,
        new DefaultHomeLayoutReplacedEvent(before, layout, initiatedAt),
      );
    }

    return layout;
  }
}
