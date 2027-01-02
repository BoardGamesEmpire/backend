import type { DatabaseService, Plugin } from '@bge/database';
import {
  NotificationType,
  PluginCategory,
  PluginReleaseChannel,
  PluginScope,
  SERVER_ADMIN_ROLE_WHERE,
} from '@bge/database';
import { NotificationsService } from '@bge/notifications-service';
import type { KnownAdvisory, PluginModuleOptions } from '@bge/plugin';
import { buildPluginModuleOptions } from '@bge/plugin';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import { PluginAdvisoryNotifier } from './plugin-advisory-notifier';

interface StoredNotification {
  createdAt: Date;
  payload: Record<string, unknown>;
  read: boolean;
  type: NotificationType;
  userId: string;
}

interface PayloadCondition {
  payload: { equals: unknown; path: [string] };
}

interface ToldQuery {
  where: PayloadCondition & {
    createdAt: { gte: Date };
    OR: PayloadCondition[];
    type: NotificationType;
    userId: { in: string[] };
  };
}

const INSTALLED_AT = new Date('2026-12-01T00:00:00.000Z');
const TOLD_AT = new Date('2026-12-27T10:00:00.000Z');

/** The stored rows a query asks for. A condition it doesn't know fails, rather than match everything. */
const matching = (rows: readonly StoredNotification[], { where }: ToldQuery): StoredNotification[] => {
  expect(Object.keys(where).sort()).toEqual(['OR', 'createdAt', 'payload', 'type', 'userId']);
  const holds = (row: StoredNotification, { payload }: PayloadCondition) =>
    row.payload[payload.path[0]] === payload.equals;

  return rows.filter(
    (row) =>
      row.type === where.type &&
      where.userId.in.includes(row.userId) &&
      row.createdAt >= where.createdAt.gte &&
      holds(row, where) &&
      where.OR.some((condition) => holds(row, condition)),
  );
};

const plugin = (overrides: Partial<Plugin> = {}): Plugin =>
  ({
    id: 'plugin-1',
    slug: 'acme.demo-sink',
    version: '1.2.0',
    installedAt: INSTALLED_AT,
    category: PluginCategory.FeedbackSink,
    scope: PluginScope.Server,
    manifestJson: buildPluginManifest(),
    ...overrides,
  }) as Plugin;

const found = (version: string, securityAdvisory: string): KnownAdvisory[] => [
  { version, channel: PluginReleaseChannel.Stable, registrySlug: 'community', bgeCompat: null, securityAdvisory },
];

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
      rows.push(...data.map((row) => ({ ...row, createdAt: TOLD_AT, read: false })));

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
          pluginSlug: 'acme.demo-sink',
          pluginName: 'Demo Sink',
          version: '1.3.0',
          securityAdvisory: 'Fixes a leak.',
        },
        createdAt: TOLD_AT,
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

  // Many fixes say no more than "fixes a security problem".
  it('tells each server admin again of the same words once the fix they were told of is installed', async () => {
    await notifier.notify(plugin(), found('1.3.0', 'Fixes a security problem.'));

    await notifier.notify(plugin({ version: '1.3.0' }), found('1.4.0', 'Fixes a security problem.'));

    expect(rows.map((row) => [row.userId, row.payload['version']])).toEqual([
      ['admin-1', '1.3.0'],
      ['admin-2', '1.3.0'],
      ['admin-1', '1.4.0'],
      ['admin-2', '1.4.0'],
    ]);
  });

  it('tells each server admin again when an old version of the plugin is installed again', async () => {
    await notifier.notify(plugin(), found('1.3.0', 'Fixes a leak.'));
    const reinstalled = plugin({ installedAt: new Date(TOLD_AT.getTime() + 1) });

    await notifier.notify(reinstalled, found('1.3.0', 'Fixes a leak.'));

    expect(toldIds()).toEqual(['admin-1', 'admin-2', 'admin-1', 'admin-2']);
  });

  it('tells each server admin of every advisory found, and of one text on two releases once', async () => {
    await notifier.notify(plugin(), [
      ...found('1.4.0', 'Fixes a leak.'),
      ...found('1.3.0', 'Fixes a second leak.'),
      ...found('1.2.1', 'Fixes a leak.'),
    ]);

    expect(rows.map((row) => [row.userId, row.payload['version']])).toEqual([
      ['admin-1', '1.4.0'],
      ['admin-2', '1.4.0'],
      ['admin-1', '1.3.0'],
      ['admin-2', '1.3.0'],
    ]);
  });

  it('does nothing with no advisory', async () => {
    await notifier.notify(plugin(), []);

    expect(db.user.findMany).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
  });

  it('names a plugin whose stored manifest cannot be read by its slug', async () => {
    await notifier.notify(plugin({ manifestJson: {} }), found('1.3.0', 'Fixes a leak.'));

    expect(rows[0]?.payload['pluginName']).toBe('acme.demo-sink');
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
