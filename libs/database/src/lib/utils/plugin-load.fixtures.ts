/**
 * TEST FIXTURES: an in-memory `plugin_process_loads` table that answers the
 * lookups `hasLivePluginLoad` and `listLivePluginLoads` send (#1083, #1325).
 *
 * Reachable only through `@bge/database/testing`, never the main barrel.
 * Beside the reader on purpose, as the Prisma error fixtures are: every spec
 * that asks "is this install loaded?" answers through this one filter, so a
 * change to the lookup's shape fails here, once, instead of passing in specs
 * that each copied the old shape. It knows only `gt` on the heartbeat, so a
 * bound written another way fails rather than passing on the wrong side of
 * the boundary.
 */

/** A load record as far as those lookups read one. */
export interface PluginLoadRecordRow {
  heartbeatAt: Date;
  installedAt: Date;
  processRole: string;
  ready: boolean;
  slug: string;
}

/** The filter `hasLivePluginLoad` sends. */
interface PluginLoadLookupWhere {
  heartbeatAt: { gt: Date };
  installedAt: Date;
  processRole: string;
  ready: boolean;
  slug: string;
}

/**
 * The filter `listLivePluginLoads` sends: what differs between plugins in one
 * `OR` arm each, and what they share beside them.
 */
interface PluginLoadListWhere {
  heartbeatAt: { gt: Date };
  OR: Pick<PluginLoadLookupWhere, 'installedAt' | 'processRole' | 'slug'>[];
  ready: boolean;
}

export interface FakePluginLoadRecords {
  /** Stands in for `pluginProcessLoad.findFirst`. */
  findFirst(args: { where: PluginLoadLookupWhere }): Promise<{ slug: string } | null>;

  /**
   * Stands in for `pluginProcessLoad.findMany` as `listLivePluginLoads` calls
   * it, one result per matching record.
   */
  findMany(args: { where: PluginLoadListWhere }): Promise<{ slug: string }[]>;

  /** The table; a spec sets or replaces it before asking. */
  rows: PluginLoadRecordRow[];
}

function matches(row: PluginLoadRecordRow, where: PluginLoadLookupWhere): boolean {
  return (
    row.slug === where.slug &&
    row.processRole === where.processRole &&
    row.installedAt.getTime() === where.installedAt.getTime() &&
    row.ready === where.ready &&
    row.heartbeatAt.getTime() > where.heartbeatAt.gt.getTime()
  );
}

export function fakePluginLoadRecords(): FakePluginLoadRecords {
  const table: FakePluginLoadRecords = {
    rows: [],
    findFirst: ({ where }) => {
      const match = table.rows.find((row) => matches(row, where));

      return Promise.resolve(match === undefined ? null : { slug: match.slug });
    },
    findMany: ({ where: { OR, ...shared } }) =>
      Promise.resolve(
        table.rows
          .filter((row) => OR.some((plugin) => matches(row, { ...plugin, ...shared })))
          .map(({ slug }) => ({ slug })),
      ),
  };

  return table;
}
