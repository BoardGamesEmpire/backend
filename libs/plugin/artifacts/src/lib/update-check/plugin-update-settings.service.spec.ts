import { PluginReleaseChannel } from '@bge/database';
import type { PluginGrantAuthorityService } from '@bge/plugin';
import {
  CLEARED_UPDATE_CHECK_RESULT,
  PluginInstallAuthorityError,
  PluginLifecycleNotFoundError,
  PluginLifecycleTombstonedError,
} from '@bge/plugin';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { PluginUpdateSettingsChangedEvent } from './plugin-update-settings.events';
import { PluginUpdateSettingsService } from './plugin-update-settings.service';

const ADMIN = 'admin-1';
const { Stable, Beta, Dev } = PluginReleaseChannel;

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'plugin-1',
  slug: 'acme.digest',
  extraReleaseChannels: [],
  updateCheckEnabled: false,
  uninstalledAt: null,
  ...overrides,
});

describe('PluginUpdateSettingsService (#1099)', () => {
  let db: MockDatabaseService;
  let authority: { isServerAdmin: jest.Mock };
  let emitter: { emit: jest.Mock };
  let service: PluginUpdateSettingsService;
  let order: string[];

  const set = (channels: PluginReleaseChannel[], slug = 'acme.digest') =>
    service.setExtraReleaseChannels({ actorId: ADMIN, slug, channels });

  /** The row as the write leaves it, after the locked read. */
  const stored = (before: Record<string, unknown>, after: Record<string, unknown> = before) => {
    db.plugin.findUnique.mockResolvedValue(before as never);
    db.plugin.findUniqueOrThrow.mockResolvedValue(after as never);
  };

  beforeEach(() => {
    order = [];
    db = createMockDatabaseService();
    db.$transaction.mockImplementation(async (run) => {
      const result = await run(db);
      order.push('commit');

      return result;
    });
    db.$queryRaw.mockResolvedValue([{ id: 'plugin-1' }]);
    db.plugin.updateMany.mockResolvedValue({ count: 1 });
    authority = { isServerAdmin: jest.fn().mockResolvedValue(true) };
    emitter = { emit: jest.fn(() => order.push('emit')) };
    service = new PluginUpdateSettingsService(
      db as never,
      authority as unknown as PluginGrantAuthorityService,
      emitter as unknown as EventEmitter2,
    );
    stored(row());
  });

  it('refuses a caller who is not a server admin before reading anything (#1099)', async () => {
    authority.isServerAdmin.mockResolvedValue(false);

    await expect(set([Beta])).rejects.toBeInstanceOf(PluginInstallAuthorityError);
    expect(authority.isServerAdmin).toHaveBeenCalledWith(ADMIN);
    expect(db.plugin.findUnique).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a plugin that is not installed (#1099)', async () => {
    db.plugin.findUnique.mockResolvedValue(null);

    await expect(set([Beta])).rejects.toBeInstanceOf(PluginLifecycleNotFoundError);
    expect(db.plugin.updateMany).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  it('refuses an uninstalled plugin, read before the lock or under it (#1099)', async () => {
    stored(row({ uninstalledAt: new Date('2026-12-01T00:00:00.000Z') }));

    await expect(set([Beta])).rejects.toBeInstanceOf(PluginLifecycleTombstonedError);

    // Uninstalled while this write waited for the row.
    db.plugin.findUnique
      .mockResolvedValueOnce(row() as never)
      .mockResolvedValueOnce(row({ uninstalledAt: new Date('2026-12-01T00:00:00.000Z') }) as never);

    await expect(set([Beta])).rejects.toBeInstanceOf(PluginLifecycleTombstonedError);
    expect(db.plugin.updateMany).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  it('stores the channels stable first, each once, and announces the change once, after commit (#1099)', async () => {
    const written = row({ extraReleaseChannels: [Beta, Dev] });
    stored(row(), written);

    await expect(set([Dev, Beta, Dev])).resolves.toEqual(written);

    expect(db.plugin.updateMany).toHaveBeenCalledWith({
      where: { id: 'plugin-1', uninstalledAt: null },
      // What the last check found may not be on a channel accepted now, and a
      // cleared plugin is due again (#1099).
      data: { extraReleaseChannels: [Beta, Dev], ...CLEARED_UPDATE_CHECK_RESULT },
    });
    expect(order).toEqual(['commit', 'emit']);
    expect(emitter.emit).toHaveBeenCalledTimes(1);

    const [name, event] = emitter.emit.mock.calls[0];
    expect(name).toBe(PluginUpdateSettingsChangedEvent.eventName);
    expect(event).toBeInstanceOf(PluginUpdateSettingsChangedEvent);
    expect(event.before).toEqual({
      id: 'plugin-1',
      slug: 'acme.digest',
      extraReleaseChannels: [],
      updateCheckEnabled: false,
    });
    expect(event.after).toEqual({
      id: 'plugin-1',
      slug: 'acme.digest',
      extraReleaseChannels: [Beta, Dev],
      updateCheckEnabled: false,
    });
  });

  it('clears the set with an empty list (#1099)', async () => {
    stored(row({ extraReleaseChannels: [Beta] }), row());

    await set([]);

    expect(db.plugin.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { extraReleaseChannels: [], ...CLEARED_UPDATE_CHECK_RESULT } }),
    );
    expect(emitter.emit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the same set', [Beta, Stable], [Stable, Beta]],
    ['an empty set again', [], []],
  ])('writes and announces nothing for %s (#1099)', async (_name, current, asked) => {
    const unchanged = row({ extraReleaseChannels: current });
    stored(unchanged);

    await expect(set(asked)).resolves.toEqual(unchanged);

    expect(db.plugin.updateMany).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  it('locks the row before it reads what it replaces (#1099)', async () => {
    db.$queryRaw.mockImplementation((() => {
      order.push('lock');

      return Promise.resolve([{ id: 'plugin-1' }]);
    }) as never);
    db.plugin.updateMany.mockImplementation((() => {
      order.push('write');

      return Promise.resolve({ count: 1 });
    }) as never);
    db.plugin.findUnique.mockImplementation((() => {
      order.push('read');

      return Promise.resolve(row());
    }) as never);

    await set([Beta]);

    expect(order).toEqual(['read', 'lock', 'read', 'write', 'commit', 'emit']);
    expect(db.$queryRaw.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ strings: expect.arrayContaining([expect.stringContaining('FOR NO KEY UPDATE')]) }),
    );
  });

  describe('setUpdateCheckEnabled', () => {
    const switchTo = (enabled: boolean, slug = 'acme.digest') =>
      service.setUpdateCheckEnabled({ actorId: ADMIN, slug, enabled });

    it('refuses a caller who is not a server admin before reading anything (#1099)', async () => {
      authority.isServerAdmin.mockResolvedValue(false);

      await expect(switchTo(true)).rejects.toBeInstanceOf(PluginInstallAuthorityError);
      expect(db.plugin.findUnique).not.toHaveBeenCalled();
    });

    it('refuses a plugin that is not installed, and an uninstalled one (#1099)', async () => {
      db.plugin.findUnique.mockResolvedValue(null);

      await expect(switchTo(true)).rejects.toBeInstanceOf(PluginLifecycleNotFoundError);

      stored(row({ uninstalledAt: new Date('2026-12-01T00:00:00.000Z') }));

      await expect(switchTo(true)).rejects.toBeInstanceOf(PluginLifecycleTombstonedError);
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('switches the check on, keeping what it found, and announces it once, after commit (#1099)', async () => {
      const written = row({ updateCheckEnabled: true });
      stored(row(), written);

      await expect(switchTo(true)).resolves.toEqual(written);

      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: { id: 'plugin-1', uninstalledAt: null },
        data: { updateCheckEnabled: true },
      });
      expect(order).toEqual(['commit', 'emit']);
      const [name, event] = emitter.emit.mock.calls[0];
      expect(name).toBe(PluginUpdateSettingsChangedEvent.eventName);
      expect(event.before).toEqual(expect.objectContaining({ updateCheckEnabled: false }));
      expect(event.after).toEqual(expect.objectContaining({ updateCheckEnabled: true }));
    });

    it.each([true, false])('writes and announces nothing when the check is already %s (#1099)', async (enabled) => {
      const unchanged = row({ updateCheckEnabled: enabled });
      stored(unchanged);

      await expect(switchTo(enabled)).resolves.toEqual(unchanged);

      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });
});
