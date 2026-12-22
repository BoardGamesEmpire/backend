import { isPrismaUniqueConstraintError } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';
import type { HomeLayoutEntry } from './home-layout-entries';
import { layoutEntriesEqual } from './home-layout-entries';
import { HomeLayoutErrorCode } from './home-layout.constants';
import type { StoredLayout } from './home-layout.view';
import { toHomeLayoutView } from './home-layout.view';

/**
 * The reads and writes of one home layout's row, a user's own or the default
 * (#1830). Each write is conditional, so two writes made at once can't both
 * win.
 */
export interface VersionedLayoutOps {
  /**
   * Creates the row at a version never used before, not even by a layout
   * since removed. Throws Prisma's unique violation when one exists.
   */
  create(entries: HomeLayoutEntry[]): Promise<StoredLayout>;

  /** Deletes the row if it is at `baseVersion`. False when no row matched. */
  deleteIf(baseVersion: number): Promise<boolean>;

  read(): Promise<StoredLayout | null>;

  /**
   * Replaces the entries and moves the version on to one never used before,
   * if the row is at `baseVersion`, and returns the row as this write left it.
   * Null when no row matched. The row comes from the write itself, never a
   * second read, which could see a later write instead (#1830).
   */
  updateIf(baseVersion: number, entries: HomeLayoutEntry[]): Promise<StoredLayout | null>;
}

/**
 * The 409 for a write made from a stale copy (#1830). It carries the layout
 * as it stands, or null when there is none, so the client can adopt it or
 * apply the user's change to it and write again.
 */
export function layoutChanged(current: StoredLayout | null): CodedHttpException {
  return new CodedHttpException(Http.Conflict, HomeLayoutErrorCode.Changed, t('errors.home_layout.changed'), {
    fields: { current: toHomeLayoutView(current) },
  });
}

/** What a replace did: the layout as it now stands, and whether this call wrote it over `before`. */
export interface LayoutReplacement {
  /** The layout this call's write replaced, or null when it created the first. Meaningful only when `written`. */
  readonly before: StoredLayout | null;

  readonly layout: StoredLayout;
  readonly written: boolean;
}

/**
 * Replaces a home layout with `entries`, written from the copy at
 * `baseVersion`, or from no layout when `baseVersion` is null (#1830).
 *
 * Entries equal to the stored ones are already at the target, so they answer
 * the stored layout whatever the base version, and nothing is written. A
 * retried save therefore never conflicts with itself. Otherwise a base version
 * that isn't the stored one, a layout removed since included, is refused with
 * the layout as it stands.
 */
export async function replaceLayout(
  ops: VersionedLayoutOps,
  entries: HomeLayoutEntry[],
  baseVersion: number | null,
): Promise<LayoutReplacement> {
  const current = await ops.read();

  if (current && layoutEntriesEqual(current.entries, entries)) {
    return { before: current, layout: current, written: false };
  }

  if (baseVersion === null) {
    if (current) {
      throw layoutChanged(current);
    }

    try {
      return { before: null, layout: await ops.create(entries), written: true };
    } catch (error) {
      // Another write created the row between the read and this create (#1830).
      if (!isPrismaUniqueConstraintError(error)) {
        throw error;
      }

      return settle(ops, entries);
    }
  }

  if (!current || current.version !== baseVersion) {
    throw layoutChanged(current);
  }

  const written = await ops.updateIf(baseVersion, entries);
  if (written) {
    return { before: current, layout: written, written: true };
  }

  return settle(ops, entries);
}

/** After a lost race: the winner's layout if it holds the same entries, else a 409 with it. */
async function settle(ops: VersionedLayoutOps, entries: HomeLayoutEntry[]): Promise<LayoutReplacement> {
  const now = await ops.read();

  if (now && layoutEntriesEqual(now.entries, entries)) {
    return { before: now, layout: now, written: false };
  }

  throw layoutChanged(now);
}

/**
 * Removes a home layout, written from the copy at `baseVersion` (#1830). No
 * layout stored is already the target, so it answers as done. A layout at
 * another version is refused with the layout as it stands. `removed` is the
 * layout this call removed, or null when there was none to remove.
 */
export async function removeLayout(
  ops: VersionedLayoutOps,
  baseVersion: number,
): Promise<{ removed: StoredLayout | null }> {
  const current = await ops.read();

  if (!current) {
    return { removed: null };
  }

  if (current.version !== baseVersion) {
    throw layoutChanged(current);
  }

  if (await ops.deleteIf(baseVersion)) {
    return { removed: current };
  }

  const now = await ops.read();
  if (!now) {
    return { removed: null };
  }

  throw layoutChanged(now);
}
