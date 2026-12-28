import type { DatabaseService, Plugin } from '@bge/database';
import { NotificationType, PluginCategory, PluginScope, SERVER_ADMIN_ROLE_WHERE } from '@bge/database';
import { NotificationsService } from '@bge/notifications-service';
import type { PluginModuleOptions } from '@bge/plugin';
import { buildPluginModuleOptions } from '@bge/plugin';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import { PluginAdvisoryNotifier } from './plugin-advisory-notifier';
import type { UpdateCandidate } from './select-update';

interface StoredNotification {
  payload: Record<string, unknown>;
  read: boolean;
  type: NotificationType;
  userId: string;
}

interface ToldQuery {
  where: {
    AND: { payload: { equals: unknown; path: [string] } }[];
    type: NotificationType;
    userId: { in: string[] };
  };
}

/** The stored rows a query asks for. A condition it doesn't know fails, rather than match everything. */
const matching = (rows: readonly StoredNotification[], { where }: ToldQuery): StoredNotification[] => {
  expect(Object.keys(where).sort()).toEqual(['AND', 'type', 'userId']);

  return rows.filter(
    (row) =>
      row.type === where.type &&
      where.userId.in.includes(row.userId) &&
      where.AND.every(({ payload }) => row.payload[payload.path[0]] === payload.equals),
  );
};

const plugin = (overrides: Partial<Plugin> = {}): Plugin =>
  ({
    id: 'plugin-1',
    slug: 'demo-sink',
    version: '1.2.0',
    category: PluginCategory.FeedbackSink,
    scope: PluginScope.Server,
    manifestJson: buildPluginManifest(),
    ...overrides,
  }) as Plugin;

const found = (version: string, securityAdvisory?: string): UpdateCandidate => ({
  channel: 'stable',
  registrySlug: 'community',
  release: {
    version,
    tarballUrl: `https://example.test/demo-sink-${version}.tgz`,
    sha256: 'a'.repeat(64),
    securityAdvisory,
  },
});

describe('PluginAdvisoryNotifier (#1099)', () => {
  let db: MockDatabaseService;
  let rows: StoredNotification[];
  let notifier: PluginAdvisoryNotifier;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  const admins = (...ids: string[]) => db.user.findMany.mockResolvedValue(ids.map((id) => ({ id })) as never);
  const toldIds = () => rows.map((row) => row.userId);

  beforeEach(() => {
    rows = [];
    db = createMockDatabaseService();
    admins('admin-1', 'admin-2');
    db.notification.findMany.mockImplementation(((query: ToldQuery) =>
      Promise.resolve(matching(rows, query))) as never);
    db.notification.createMany.mockImplementation((({ data }: { data: StoredNotification[] }) => {
      rows.push(...data.map((row) => ({ ...row, read: false })));

      return Promise.resolve({ count: data.length });
    }) as never);
    notifier = new PluginAdvisoryNotifier(
      db as unknown as DatabaseService,
      new NotificationsService(db as unknown as DatabaseService),
      buildPluginModuleOptions() as PluginModuleOptions,
    );
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('tells each server admin once, naming the plugin, the version and the advisory', async () => {
    await notifier.notify(plugin(), found('1.3.0', 'Fixes a leak.'));

    expect(db.user.findMany).toHaveBeenCalledWith({
      where: { roles: { some: { role: SERVER_ADMIN_ROLE_WHERE } } },
      select: { id: true },
    });
    expect(rows).toEqual(
      ['admin-1', 'admin-2'].map((userId) => ({
        userId,
        type: NotificationType.PluginSecurityAdvisory,
        payload: {
          pluginSlug: 'demo-sink',
          pluginName: 'Demo Sink',
          version: '1.3.0',
          securityAdvisory: 'Fixes a leak.',
        },
        read: false,
      })),
    );
  });

  it.each([true, false])('tells no one again whose notification of this advisory is read: %s', async (read) => {
    await notifier.notify(plugin(), found('1.3.0', 'Fixes a leak.'));
    rows = rows.map((row) => ({ ...row, read }));

    await notifier.notify(plugin(), found('1.4.0', 'Fixes a leak.'));

    expect(rows).toHaveLength(2);
  });

  it('tells a server admin who has not heard of this advisory, and not one who has', async () => {
    admins('admin-1');
    await notifier.notify(plugin(), found('1.3.0', 'Fixes a leak.'));
    admins('admin-1', 'admin-2');

    await notifier.notify(plugin(), found('1.3.0', 'Fixes a leak.'));

    expect(toldIds()).toEqual(['admin-1', 'admin-2']);
  });

  it.each([
    ['another advisory', plugin(), 'Fixes a second leak.'],
    ['the same advisory on another plugin', plugin({ slug: 'other-sink' }), 'Fixes a leak.'],
  ])('tells each server admin of %s', async (_name, about, securityAdvisory) => {
    await notifier.notify(plugin(), found('1.3.0', 'Fixes a leak.'));

    await notifier.notify(about, found('1.4.0', securityAdvisory));

    expect(toldIds()).toEqual(['admin-1', 'admin-2', 'admin-1', 'admin-2']);
  });

  it('does nothing for a release with no advisory', async () => {
    await notifier.notify(plugin(), found('1.3.0'));

    expect(db.user.findMany).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
  });

  it('names a plugin whose stored manifest cannot be read by its slug', async () => {
    await notifier.notify(plugin({ manifestJson: {} }), found('1.3.0', 'Fixes a leak.'));

    expect(rows[0]?.payload['pluginName']).toBe('demo-sink');
  });

  it('warns when there is no server admin to tell', async () => {
    admins();

    await notifier.notify(plugin(), found('1.3.0', 'Fixes a leak.'));

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('No server admins'));
    expect(db.notification.createMany).not.toHaveBeenCalled();
  });

  it('logs a failed write rather than fail the check that found the release', async () => {
    db.notification.createMany.mockRejectedValue(new Error('down'));

    await expect(notifier.notify(plugin(), found('1.3.0', 'Fixes a leak.'))).resolves.toBeUndefined();

    expect(error).toHaveBeenCalled();
  });
});
