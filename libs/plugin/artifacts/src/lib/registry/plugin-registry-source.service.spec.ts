import type { PluginRegistrySource } from '@bge/database';
import { uniqueViolation } from '@bge/database/testing';
import type { PluginGrantAuthorityService } from '@bge/plugin';
import { PluginInstallAuthorityError } from '@bge/plugin';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, rawQueryText } from '@bge/testing';
import type { RegistryIndex } from '@boardgamesempire/plugin-manifest';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import {
  PluginRegistrySourceAddedEvent,
  PluginRegistrySourceRemovedEvent,
  PluginRegistrySourceUpdatedEvent,
} from './plugin-registry-source.events';
import { PluginRegistrySourceService } from './plugin-registry-source.service';
import type { PluginRegistryClient } from './plugin-registry.client';
import {
  PluginRegistrySourceAddressError,
  PluginRegistrySourceNotFoundError,
  PluginRegistrySourceOfficialError,
  PluginRegistrySourceSlugTakenError,
  PluginRegistryUnreachableError,
} from './registry.errors';

const ADMIN = 'admin-1';
const NOW = new Date('2026-12-24T12:00:00.000Z');
const ADDRESS = 'https://registry.acme.test/index.json?token=secret';

const indexOf = (overrides: Partial<RegistryIndex> = {}): RegistryIndex => ({
  registrySchemaVersion: 1,
  slug: 'acme',
  name: 'Acme plugins',
  entries: [],
  ...overrides,
});

const row = (overrides: Partial<PluginRegistrySource> = {}): PluginRegistrySource => ({
  id: 'src-2',
  slug: 'acme',
  name: 'Acme plugins',
  indexUrl: ADDRESS,
  official: false,
  enabled: true,
  releaseChannels: [],
  addedById: ADMIN,
  registrySchemaVersion: 1,
  lastFetchedAt: NOW,
  lastFetchError: null,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const official = () => row({ id: 'src-1', slug: 'bge-official', official: true, addedById: null });

describe('PluginRegistrySourceService (#1101)', () => {
  let db: MockDatabaseService;
  let tx: MockDatabaseService;
  let client: { readAddress: jest.Mock };
  let authority: { isServerAdmin: jest.Mock };
  let emitter: { emit: jest.Mock };
  let service: PluginRegistrySourceService;

  /** The row the transaction reads; `update` answers it with the change applied. */
  const givenStored = (stored: PluginRegistrySource | null) => {
    tx.pluginRegistrySource.findUnique.mockResolvedValue(stored as never);
    tx.pluginRegistrySource.update.mockImplementation((async ({ data }: { data: Partial<PluginRegistrySource> }) => ({
      ...stored,
      ...data,
    })) as never);
  };

  const emitted = () => {
    expect(emitter.emit).toHaveBeenCalledTimes(1);
    const [name, event] = emitter.emit.mock.calls[0];

    return { name, event };
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    db = createMockDatabaseService();
    tx = createMockDatabaseService();
    db.$transaction.mockImplementation((run) => run(tx));
    tx.plugin.findMany.mockResolvedValue([]);
    client = { readAddress: jest.fn().mockResolvedValue(indexOf()) };
    authority = { isServerAdmin: jest.fn().mockResolvedValue(true) };
    emitter = { emit: jest.fn() };
    db.pluginRegistrySource.create.mockImplementation((async ({ data }: { data: Partial<PluginRegistrySource> }) =>
      row(data)) as never);
    service = new PluginRegistrySourceService(
      client as unknown as PluginRegistryClient,
      db as never,
      authority as unknown as PluginGrantAuthorityService,
      emitter as unknown as EventEmitter2,
    );
  });

  afterEach(() => jest.useRealTimers());

  describe('a caller who is not a server admin', () => {
    it.each([
      ['add', () => service.add({ actorId: 'user-1', indexUrl: ADDRESS })],
      ['update', () => service.update({ actorId: 'user-1', registrySlug: 'acme', enabled: false })],
      ['remove', () => service.remove({ actorId: 'user-1', registrySlug: 'acme' })],
    ])('is refused by %s before any read or fetch', async (_, write) => {
      authority.isServerAdmin.mockResolvedValue(false);

      await expect(write()).rejects.toBeInstanceOf(PluginInstallAuthorityError);

      expect(authority.isServerAdmin).toHaveBeenCalledWith('user-1');
      expect(client.readAddress).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.pluginRegistrySource.create).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('add', () => {
    const add = (indexUrl = ADDRESS) => service.add({ actorId: ADMIN, indexUrl });

    it('takes the slug and name from the index, and records the read it made', async () => {
      const added = await add();

      expect(client.readAddress).toHaveBeenCalledWith(ADDRESS);
      expect(db.pluginRegistrySource.create).toHaveBeenCalledWith({
        data: {
          slug: 'acme',
          name: 'Acme plugins',
          indexUrl: ADDRESS,
          official: false,
          addedById: ADMIN,
          lastFetchedAt: NOW,
          lastFetchError: null,
          registrySchemaVersion: 1,
        },
      });
      expect(added.slug).toBe('acme');

      const { name, event } = emitted();
      expect(name).toBe(PluginRegistrySourceAddedEvent.eventName);
      expect(event).toBeInstanceOf(PluginRegistrySourceAddedEvent);
      expect(event).toMatchObject({ before: null, after: { slug: 'acme' }, subjectId: 'src-2' });
      expect(JSON.stringify(event)).not.toContain('token');
    });

    it.each(['https://user@registry.acme.test/index.json', 'https://:pass@registry.acme.test/index.json'])(
      'refuses an address with a username or password, before any request: %s',
      async (indexUrl) => {
        await expect(add(indexUrl)).rejects.toEqual(new PluginRegistrySourceAddressError('credentials'));

        expect(client.readAddress).not.toHaveBeenCalled();
        expect(db.pluginRegistrySource.create).not.toHaveBeenCalled();
      },
    );

    it('passes on a read error, and writes nothing', async () => {
      const unreachable = new PluginRegistryUnreachableError(null, 'timeout', null);
      client.readAddress.mockRejectedValue(unreachable);

      await expect(add()).rejects.toBe(unreachable);

      expect(db.pluginRegistrySource.create).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    // The unique index is the only check, so a source already there and an add
    // that lost a race answer the same, never a 500.
    it.each(['bge-official', 'acme'])('refuses the slug %s that a source already has', async (slug) => {
      client.readAddress.mockResolvedValue(indexOf({ slug }));
      db.pluginRegistrySource.create.mockRejectedValue(uniqueViolation({ target: ['slug'] }));

      await expect(add()).rejects.toEqual(new PluginRegistrySourceSlugTakenError(slug));
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('lets another failure of the insert through', async () => {
      const broken = new Error('the database is down');
      db.pluginRegistrySource.create.mockRejectedValue(broken);

      await expect(add()).rejects.toBe(broken);
    });

    const nameStored = async (name: string) => {
      client.readAddress.mockResolvedValue(indexOf({ name }));
      await add();

      return db.pluginRegistrySource.create.mock.calls[0][0].data.name;
    };

    it('removes control characters from the name and trims it', async () => {
      // Postgres refuses a NUL byte in text.
      await expect(nameStored('  Acme\u0000 plug\nins\u007f ')).resolves.toBe('Acme plugins');
    });

    it('cuts the name to 200 characters, never through one', async () => {
      await expect(nameStored(`${'a'.repeat(199)}😀 and more`)).resolves.toBe('a'.repeat(199));
    });

    it('uses the slug when nothing is left of the name', async () => {
      await expect(nameStored(' \u0001 ')).resolves.toBe('acme');
    });
  });

  describe('update', () => {
    const update = (changes: { enabled?: boolean; releaseChannels?: ('Stable' | 'Beta' | 'Dev')[] | null }) =>
      service.update({ actorId: ADMIN, registrySlug: 'acme', ...changes });

    it('reads the row under its lock and writes it in one transaction, then announces the change', async () => {
      givenStored(row());

      await expect(update({ enabled: false })).resolves.toMatchObject({ enabled: false });

      expect(rawQueryText(tx.$queryRaw.mock.calls[0]?.[0])).toContain('FOR NO KEY UPDATE');
      expect(tx.pluginRegistrySource.update).toHaveBeenCalledWith({
        where: { slug: 'acme' },
        data: { enabled: false },
      });
      expect(db.pluginRegistrySource.update).not.toHaveBeenCalled();

      const { name, event } = emitted();
      expect(name).toBe(PluginRegistrySourceUpdatedEvent.eventName);
      expect(event).toMatchObject({ before: { enabled: true }, after: { enabled: false } });
    });

    it('stores a set of channels in one order, and null as the empty list', async () => {
      givenStored(row());

      await update({ releaseChannels: ['Beta', 'Stable'] });
      expect(tx.pluginRegistrySource.update).toHaveBeenLastCalledWith({
        where: { slug: 'acme' },
        data: { releaseChannels: ['Stable', 'Beta'] },
      });

      givenStored(row({ releaseChannels: ['Beta'] }));
      await update({ releaseChannels: null });
      expect(tx.pluginRegistrySource.update).toHaveBeenLastCalledWith({
        where: { slug: 'acme' },
        data: { releaseChannels: [] },
      });
    });

    it.each([
      ['the switch', row(), { enabled: true }],
      ['no set of its own', row(), { releaseChannels: null }],
      [
        'the same set, said in another order',
        row({ releaseChannels: ['Stable', 'Beta'] }),
        { releaseChannels: ['Beta', 'Stable'] as ('Beta' | 'Stable')[] },
      ],
      ['nothing', row(), {}],
    ])('writes and announces nothing when %s is already so', async (_, stored, changes) => {
      givenStored(stored);

      await expect(update(changes)).resolves.toEqual(stored);

      expect(tx.pluginRegistrySource.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('switches off the official source and gives it its own channels', async () => {
      givenStored(official());

      await expect(
        service.update({ actorId: ADMIN, registrySlug: 'bge-official', enabled: false, releaseChannels: ['Beta'] }),
      ).resolves.toMatchObject({ enabled: false, releaseChannels: ['Beta'] });
    });

    it('refuses a source this server does not have', async () => {
      givenStored(null);

      await expect(update({ enabled: false })).rejects.toEqual(new PluginRegistrySourceNotFoundError('acme'));
      expect(tx.pluginRegistrySource.update).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    const remove = (registrySlug = 'acme') => service.remove({ actorId: ADMIN, registrySlug });

    it('lists the plugins installed from it by slug, deletes only the source, and announces it', async () => {
      givenStored(row());
      tx.plugin.findMany.mockResolvedValue([{ slug: 'digest', version: '1.2.0' }] as never);

      await expect(remove()).resolves.toEqual({ plugins: [{ slug: 'digest', version: '1.2.0' }] });

      expect(rawQueryText(tx.$queryRaw.mock.calls[0]?.[0])).toContain('FOR UPDATE');
      expect(tx.plugin.findMany).toHaveBeenCalledWith({
        where: { registrySlug: 'acme', uninstalledAt: null },
        select: { slug: true, version: true },
        orderBy: { slug: 'asc' },
      });
      expect(tx.pluginRegistrySource.delete).toHaveBeenCalledWith({ where: { slug: 'acme' } });
      for (const write of [tx.plugin.update, tx.plugin.updateMany, tx.plugin.delete, tx.plugin.deleteMany]) {
        expect(write).not.toHaveBeenCalled();
      }

      const { name, event } = emitted();
      expect(name).toBe(PluginRegistrySourceRemovedEvent.eventName);
      expect(event).toMatchObject({ action: 'delete', before: { slug: 'acme' }, after: null });
    });

    it('refuses to remove the official source', async () => {
      givenStored(official());

      await expect(remove('bge-official')).rejects.toEqual(new PluginRegistrySourceOfficialError('bge-official'));
      expect(tx.pluginRegistrySource.delete).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses a source this server does not have', async () => {
      givenStored(null);

      await expect(remove()).rejects.toEqual(new PluginRegistrySourceNotFoundError('acme'));
      expect(tx.pluginRegistrySource.delete).not.toHaveBeenCalled();
    });
  });

  // Postgres refuses a NUL byte in text. The routes' `%00` is refused before
  // routing (#1504), so this is for a caller that doesn't come through them.
  describe('a slug no source can have', () => {
    it.each([
      ['update', () => service.update({ actorId: ADMIN, registrySlug: 'ac\u0000me', enabled: false })],
      ['remove', () => service.remove({ actorId: ADMIN, registrySlug: 'ac\u0000me' })],
    ])('is not found by %s, with no query', async (_, write) => {
      await expect(write()).rejects.toBeInstanceOf(PluginRegistrySourceNotFoundError);

      expect(db.$transaction).not.toHaveBeenCalled();
    });
  });
});
