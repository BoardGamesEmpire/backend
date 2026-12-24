import type { PluginRegistrySource } from '@bge/database';
import { DatabaseService, isPrismaUniqueConstraintError, PluginReleaseChannel, Prisma } from '@bge/database';
import {
  cutText,
  MANIFEST_RELEASE_CHANNEL_TO_PRISMA,
  PluginGrantAuthorityService,
  PluginInstallAuthorityError,
} from '@bge/plugin';
import { PLUGIN_RELEASE_CHANNELS, PLUGIN_SLUG_PATTERN } from '@boardgamesempire/plugin-manifest';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { carriesCredentials } from '../receive/plugin-artifact.receiver';
import {
  PluginRegistrySourceAddedEvent,
  PluginRegistrySourceRemovedEvent,
  pluginRegistrySourceSnapshot,
  PluginRegistrySourceUpdatedEvent,
} from './plugin-registry-source.events';
import { PluginRegistryClient } from './plugin-registry.client';
import {
  PluginRegistrySourceAddressError,
  PluginRegistrySourceNotFoundError,
  PluginRegistrySourceOfficialError,
  PluginRegistrySourceSlugTakenError,
} from './registry.errors';

/** The longest display name a source takes from its index. */
const PLUGIN_REGISTRY_NAME_MAX_LENGTH = 200;

/**
 * A source's name from its index, which a registry chooses: without control
 * characters (Postgres refuses a NUL byte), trimmed and cut. A name with
 * nothing left becomes the slug (#1101).
 */
const sourceName = (name: string, slug: string): string =>
  cutText(name.replace(/\p{Cc}/gu, '').trim(), PLUGIN_REGISTRY_NAME_MAX_LENGTH).trimEnd() || slug;

/** A set of channels in the one order it is stored in, the more settled first. */
const inStoredOrder = (channels: readonly PluginReleaseChannel[]): PluginReleaseChannel[] =>
  PLUGIN_RELEASE_CHANNELS.map((channel) => MANIFEST_RELEASE_CHANNEL_TO_PRISMA[channel]).filter((channel) =>
    channels.includes(channel),
  );

const sameChannels = (a: readonly PluginReleaseChannel[], b: readonly PluginReleaseChannel[]): boolean =>
  a.length === b.length && a.every((channel) => b.includes(channel));

/** A server admin's change to a registry source (#1101). `undefined` leaves a field as it is. */
export interface UpdatePluginRegistrySourceInput {
  readonly actorId: string;
  readonly enabled?: boolean;
  readonly registrySlug: string;

  /** The source's own set of release channels; null, or an empty set, to follow the server's. */
  readonly releaseChannels?: PluginReleaseChannel[] | null;
}

/** A plugin installed from a registry source that was removed; it stays installed. */
export interface PluginFromRemovedRegistry {
  readonly slug: string;
  readonly version: string;
}

/**
 * A server admin's writes to the registry sources (#1101): adding one by its
 * address, switching one on or off, giving one its own release channels, and
 * removing one. Reading is `PluginRegistryCatalog`'s.
 *
 * Every method checks `isServerAdmin` before it reads or fetches anything, and
 * announces each change it makes, once, after it has committed.
 *
 * Installed plugins are never touched: they keep the registry's slug as a
 * record of where they came from, whatever happens to its source.
 */
@Injectable()
export class PluginRegistrySourceService {
  constructor(
    private readonly client: PluginRegistryClient,
    private readonly db: DatabaseService,
    private readonly authority: PluginGrantAuthorityService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Adds the registry at `indexUrl`. Its index says who it is: the source takes
   * its slug and name from it, so an address that can't be read adds nothing.
   * A slug a source already has, `bge-official` included, is refused.
   */
  async add({ actorId, indexUrl }: { actorId: string; indexUrl: string }): Promise<PluginRegistrySource> {
    await this.assertServerAdmin(actorId);

    // The address is stored and shown, and a password in it would be too.
    if (carriesCredentials(indexUrl)) {
      throw new PluginRegistrySourceAddressError('credentials');
    }

    const initiatedAt = new Date();
    // Outside any transaction: a slow registry holds no connection.
    const index = await this.client.readAddress(indexUrl);
    let added: PluginRegistrySource;

    try {
      added = await this.db.pluginRegistrySource.create({
        data: {
          slug: index.slug,
          name: sourceName(index.name, index.slug),
          indexUrl,
          official: false,
          addedById: actorId,
          // The read that was just made is the source's first.
          lastFetchedAt: new Date(),
          lastFetchError: null,
          registrySchemaVersion: index.registrySchemaVersion,
        },
      });
    } catch (err) {
      // The slug's is the only unique an insert here can break: the id is
      // generated. It also answers the loser of two adds at once.
      if (isPrismaUniqueConstraintError(err)) {
        throw new PluginRegistrySourceSlugTakenError(index.slug);
      }

      throw err;
    }

    this.eventEmitter.emit(
      PluginRegistrySourceAddedEvent.eventName,
      new PluginRegistrySourceAddedEvent(pluginRegistrySourceSnapshot(added), initiatedAt),
    );

    return added;
  }

  /**
   * Switches a source on or off, or changes its release channels. The official
   * source can be changed like any other. A change that leaves the source as it
   * was writes nothing and announces nothing.
   */
  async update({
    actorId,
    enabled,
    registrySlug,
    releaseChannels,
  }: UpdatePluginRegistrySourceInput): Promise<PluginRegistrySource> {
    await this.assertServerAdmin(actorId);
    this.assertPossibleSlug(registrySlug);

    const initiatedAt = new Date();
    const changes = {
      ...(enabled === undefined ? {} : { enabled }),
      ...(releaseChannels === undefined ? {} : { releaseChannels: inStoredOrder(releaseChannels ?? []) }),
    };

    const { before, after } = await this.db.$transaction(async (tx) => {
      // The lock makes two admins' changes to one source take turns, so each
      // event names the state it really replaced.
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM plugin_registry_sources WHERE slug = ${registrySlug} FOR NO KEY UPDATE`,
      );
      const stored = await tx.pluginRegistrySource.findUnique({ where: { slug: registrySlug } });
      if (stored === null) {
        throw new PluginRegistrySourceNotFoundError(registrySlug);
      }

      const unchanged =
        (changes.enabled === undefined || changes.enabled === stored.enabled) &&
        (changes.releaseChannels === undefined || sameChannels(changes.releaseChannels, stored.releaseChannels));
      if (unchanged) {
        return { before: stored, after: null };
      }

      return {
        before: stored,
        after: await tx.pluginRegistrySource.update({ where: { slug: registrySlug }, data: changes }),
      };
    });

    if (after === null) {
      return before;
    }

    this.eventEmitter.emit(
      PluginRegistrySourceUpdatedEvent.eventName,
      new PluginRegistrySourceUpdatedEvent(
        pluginRegistrySourceSnapshot(before),
        pluginRegistrySourceSnapshot(after),
        initiatedAt,
      ),
    );

    return after;
  }

  /**
   * Removes a source, and answers the plugins installed from it, which stay
   * installed. The official source can't be removed; switching it off is how a
   * server stops using it.
   */
  async remove({
    actorId,
    registrySlug,
  }: {
    actorId: string;
    registrySlug: string;
  }): Promise<{ plugins: PluginFromRemovedRegistry[] }> {
    await this.assertServerAdmin(actorId);
    this.assertPossibleSlug(registrySlug);

    const initiatedAt = new Date();
    const { removed, plugins } = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM plugin_registry_sources WHERE slug = ${registrySlug} FOR UPDATE`);
      const stored = await tx.pluginRegistrySource.findUnique({ where: { slug: registrySlug } });
      if (stored === null) {
        throw new PluginRegistrySourceNotFoundError(registrySlug);
      }

      // A trigger refuses this delete too; answering here names the reason.
      if (stored.official) {
        throw new PluginRegistrySourceOfficialError(registrySlug);
      }

      const installed = await tx.plugin.findMany({
        where: { registrySlug, uninstalledAt: null },
        select: { slug: true, version: true },
        orderBy: { slug: 'asc' },
      });
      await tx.pluginRegistrySource.delete({ where: { slug: registrySlug } });

      return { removed: stored, plugins: installed };
    });

    this.eventEmitter.emit(
      PluginRegistrySourceRemovedEvent.eventName,
      new PluginRegistrySourceRemovedEvent(pluginRegistrySourceSnapshot(removed), initiatedAt),
    );

    return { plugins };
  }

  private async assertServerAdmin(actorId: string): Promise<void> {
    if (!(await this.authority.isServerAdmin(actorId))) {
      throw new PluginInstallAuthorityError(actorId);
    }
  }

  /**
   * A slug no source can have is not asked about. The routes' own `%00` is
   * refused before routing (#1504), so this keeps a caller that doesn't come
   * through them from sending Postgres a NUL byte, which it refuses in text.
   */
  private assertPossibleSlug(registrySlug: string): void {
    if (!PLUGIN_SLUG_PATTERN.test(registrySlug)) {
      throw new PluginRegistrySourceNotFoundError(registrySlug);
    }
  }
}
