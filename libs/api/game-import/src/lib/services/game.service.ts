import { convertToMarkdown } from '@bge/content-format';
import type { Upstream } from '@bge/database';
import {
  ContentFormat,
  ContentType,
  DatabaseService,
  GameType,
  isPrismaUniqueConstraintError,
  Prisma,
  Reach,
} from '@bge/database';
import type { GameMatch, StoredCrossReference } from '@bge/gateway-registry';
import {
  findMatchingGame,
  toStoredContentType,
  toStoredCrossReferences,
  toStoredFamilyType,
  toStoredGameType,
} from '@bge/gateway-registry';
import { ServiceAccountService } from '@bge/services';
import type { FamilyEntry } from '@bge/vocabulary';
import { VocabularyLinkService } from '@bge/vocabulary';
import type { GameData } from '@boardgamesempire/proto-gateway';
import { DlcData } from '@boardgamesempire/proto-gateway';
import { Injectable, Logger } from '@nestjs/common';
import { IMPORT_TRANSACTION_OPTIONS } from '../constants/import-transaction.constants';
import type { ImportJobResult, PlatformGameRef } from '../interfaces/import-job.interface';
import { lockGame, lockGameIdentities } from '../utils/match-lock';
import type { ImportChoices } from './base-game-link.service';
import { BaseGameLinkService } from './base-game-link.service';
import type { ScalarInput, StoredScalars } from './fill-empty';
import { emptyScalarsOnly, FILLABLE_SCALARS } from './fill-empty';
import { toReleaseDate, toReleaseRegion } from './helpers';
import { PersonUpsertService } from './person.service';
import { PlatformUpsertService } from './platform.service';
import { ProductGameLinkService } from './product-game-link.service';

interface UpsertedGame {
  /**
   * The content type the game ends up with: the one just written, or the
   * game's own where the import leaves it alone, as it does on a frozen game
   * and on one another DataGateway brought first. The add-on links follow it
   * (#1391, #927).
   */
  contentType: ContentType;

  gameId: string;

  /**
   * True when the import came through the game's first DataGateway, the one of
   * its oldest DataGateway link among those that aren't deleted. That one
   * updates the game; any other only fills what is empty (#927).
   */
  isFirstDataGateway: boolean;

  isFrozen: boolean;

  /** True when this import created the game. */
  isNew: boolean;
}

/** A DataGateway link and its game, as an import reads them before it writes. */
interface StoredGameSource extends StoredLinkIds {
  crossReferences: readonly StoredCrossReference[];

  game: StoredScalars & {
    contentType: ContentType;
    frozenAt: Date | null;

    /** The game's oldest DataGateway link whose DataGateway isn't deleted, alone. */
    gameSources: readonly { id: string }[];

    gameType: GameType | null;
    id: string;
  };

  id: string;
}

/** What the transaction that stores a new DataGateway link came to (#927). */
type StoredLink =
  | { gameId: string; kind: 'created'; match: GameMatch }
  /** The link was there already, or is now on the game another DataGateway brought. */
  | { kind: 'linked' }
  /** Nothing was stored: the item matched another game by the time the first was locked. */
  | { kind: 'match-moved' };

/** The lists of a game an import writes. Each is filled as one field (#927). */
type GameLists = Pick<
  GameData,
  'artists' | 'categories' | 'designers' | 'dlc' | 'families' | 'mechanics' | 'publishers'
>;

type VocabularyList = Exclude<keyof GameLists, 'dlc'>;

/** A DLC as sent, with the platform of each of its releases resolved. */
interface ResolvedDlc extends Omit<DlcData, 'releases'> {
  releases: { platformId: string; region: ReturnType<typeof toReleaseRegion>; releaseDate: Date | undefined }[];
}

/** The lists of a game as they are stored: ids of records, and DLC ready to write. */
type ResolvedLists = Record<VocabularyList, string[]> & { dlc: ResolvedDlc[] };

@Injectable()
export class GameUpsertService {
  private readonly logger = new Logger(GameUpsertService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly vocabulary: VocabularyLinkService,
    private readonly persons: PersonUpsertService,
    private readonly platform: PlatformUpsertService,
    private readonly serviceAccount: ServiceAccountService,
    private readonly baseGameLinks: BaseGameLinkService,
    private readonly productGameLinks: ProductGameLinkService,
  ) {}

  /**
   * Imports a game from `gatewayId`, whose free text arrives in
   * `contentFormat`, null when the DataGateway declared none.
   *
   * The game's DataGateway link stores the base game ids its DataGateway sent,
   * and the game is then linked to its base games and its add-ons in the game
   * catalog. `choices` are the import request's: they link an expansion to the
   * games it was chosen with when its DataGateway names no base game (#971,
   * #122). The products in the game catalog whose DataGateway link names this
   * game are linked to it (#1576).
   *
   * A game another DataGateway already brought gets a link of this one rather
   * than a second copy, when their ids at the upstreams match (#927).
   */
  async upsert(
    fetched: GameData,
    gatewayId: string,
    contentFormat: ContentFormat | null,
    choices: ImportChoices = {},
  ): Promise<ImportJobResult> {
    const gameData = inMarkdown(fetched, contentFormat);
    const game = await this.upsertGameRecord(gameData, gatewayId);
    const { contentType, gameId } = game;

    const platformGames = await this.upsertRelations(game, gameData, gatewayId);

    // After the DataGateway link holds the base game ids, which is what lets
    // an add-on and its base game find each other in either order (#971).
    const { baseGameIds, baseGameToAdd, isExpansion } = await this.baseGameLinks.link({
      gameId,
      gatewayId,
      externalId: gameData.externalId,
      contentType,
      baseExternalIds: gameData.baseGameExternalIds ?? [],
      ...choices,
    });

    // After the DataGateway link is stored, so a product stored meanwhile finds
    // this game if this look misses it (#1576).
    await this.productGameLinks.linkGame({ externalId: gameData.externalId, gameId, gatewayId });

    return { gameId, platformGames, baseGameIds, baseGameToAdd, isExpansion };
  }

  private async upsertGameRecord(gameData: GameData, gatewayId: string): Promise<UpsertedGame> {
    const existingSource = await this.findGameSource(this.db, gatewayId, gameData.externalId);
    if (existingSource) {
      return this.applyExistingGameUpdate(existingSource, gameData, gatewayId);
    }

    // An imported game is the server's, not the requester's, and that ownership
    // is what keeps it Public (`updateGame` refuses to privatize one). Created
    // if missing, not merely resolved: otherwise the account exists only once
    // the first Owner's provisioning has run, and nothing orders an import after
    // that. Outside the try, so a failure here is never read as the GameSource
    // race.
    const owner = await this.serviceAccount.resolveOrEnsure();
    const gateway = await this.db.dataGateway.findUnique({ where: { id: gatewayId }, select: { upstream: true } });

    let stored: StoredLink;
    try {
      // Each new start needs another import to have moved the match meanwhile.
      do {
        stored = await this.linkOrCreateGame(
          gameData,
          { id: gatewayId, upstream: gateway?.upstream ?? null },
          owner.id,
        );
      } while (stored.kind === 'match-moved');
    } catch (error) {
      // A concurrent duplicate import can win the race between our findUnique
      // and this create, tripping the GameSource(gatewayId, externalId) unique
      // constraint (the only unique on this write — Game itself has none). The
      // locks rule that out only for a DataGateway with an upstream.
      // Recover as the vocabulary links do: re-fetch the winner and fall
      // through to the update path, so the losing job reports success for a
      // game that IS now in the system instead of failing terminally and
      // notifying the user ImportFailed (import jobs are single-attempt).
      if (isPrismaUniqueConstraintError(error)) {
        const raced = await this.findGameSource(this.db, gatewayId, gameData.externalId);
        if (raced) {
          this.logger.debug(
            `Concurrent import race for externalId=${gameData.externalId}; recovered game id=${raced.game.id}`,
          );
          return this.applyExistingGameUpdate(raced, gameData, gatewayId);
        }
      }

      throw error;
    }

    if (stored.kind === 'created') {
      this.logCreated(stored, gatewayId, gameData.externalId);
      return {
        contentType: toDbContentType(gameData.contentType),
        gameId: stored.gameId,
        isFirstDataGateway: true,
        isFrozen: false,
        isNew: true,
      };
    }

    // The game is written after the commit, the way a re-import writes it, so
    // the locks are held briefly. An import that fails in between leaves the
    // link, and the next one finds it and fills again (#927).
    const linked = await this.findGameSource(this.db, gatewayId, gameData.externalId);
    if (!linked) {
      throw new Error(
        `The game of DataGateway ${gatewayId}'s item ${gameData.externalId} was deleted while it was being imported`,
      );
    }

    return this.applyExistingGameUpdate(linked, gameData, gatewayId);
  }

  /**
   * Stores the DataGateway link of an item the server has no link to: on the
   * game another DataGateway already brought, or on a new game (#927).
   *
   * Every query runs on the transaction's own client. The locks on the ids come
   * first, so that an import of the same game that got here earlier has
   * committed by the time this one looks, for its own link as well as for a
   * match.
   *
   * They don't hold back an import of another item that matches the same game,
   * such as a second Steam app that IGDB names for it. So a match locks the game
   * and looks again, and the second answer is the one that counts: a link that
   * import stored meanwhile refuses the match.
   *
   * The second look can also find another game, when a re-import moved the
   * cross-reference meanwhile. That game isn't locked, and locking it while
   * holding the first could deadlock, so the transaction ends with nothing
   * stored, and the caller starts over.
   */
  private linkOrCreateGame(
    gameData: GameData,
    gateway: { id: string; upstream: Upstream | null },
    ownerId: string,
  ): Promise<StoredLink> {
    const { externalId } = gameData;
    const crossReferences = toStoredCrossReferences(gameData.crossReferences);
    const link = {
      gatewayId: gateway.id,
      externalId,
      sourceUrl: gameData.sourceUrl,
      ...storedLinkIds(gameData),
      crossReferences: { create: crossReferences },
    };

    return this.db.$transaction(async (tx): Promise<StoredLink> => {
      const ownId = gateway.upstream === null ? [] : [{ itemId: externalId, upstream: gateway.upstream }];
      await lockGameIdentities(tx, [...ownId, ...crossReferences]);

      if (await this.findGameSource(tx, gateway.id, externalId)) {
        return { kind: 'linked' };
      }

      const incoming = {
        contentType: toDbContentType(gameData.contentType),
        crossReferences,
        externalId,
        gatewayId: gateway.id,
        upstream: gateway.upstream,
      };
      let match = await findMatchingGame(tx, incoming);
      if (match.kind === 'match') {
        const { gameId: lockedId } = match;
        await lockGame(tx, lockedId);
        match = await findMatchingGame(tx, incoming);
        if (match.kind === 'match' && match.gameId !== lockedId) {
          return { kind: 'match-moved' };
        }
      }

      if (match.kind === 'match') {
        const { _max: latest } = await tx.gameSource.aggregate({
          where: { gameId: match.gameId },
          _max: { announcedAt: true, createdAt: true },
        });

        await tx.gameSource.create({
          data: {
            ...link,
            gameId: match.gameId,
            // Announced only if the game was. One whose first import failed is
            // still to be announced, by whichever import completes (#2069).
            announcedAt: latest.announcedAt && new Date(),
            // After every link the game has, so this one is never the first:
            // two can share a millisecond, and workers' clocks can differ.
            createdAt: new Date(Math.max(Date.now(), (latest.createdAt?.getTime() ?? 0) + 1)),
          },
          select: { id: true },
        });
        return { kind: 'linked' };
      }

      const { id: gameId } = await tx.game.create({
        data: {
          ...this.buildCreateInput(gameData),
          createdBy: { connect: { id: ownerId } },
          gameSources: { create: link },
        },
        select: { id: true },
      });

      return { gameId, kind: 'created', match };
    }, IMPORT_TRANSACTION_OPTIONS);
  }

  /** A refused match leaves the server with two copies, so an operator can see why (#927). */
  private logCreated(
    { gameId, match }: Extract<StoredLink, { kind: 'created' }>,
    gatewayId: string,
    externalId: string,
  ): void {
    if (match.kind === 'refused') {
      this.logger.log(
        `Created game id=${gameId} for DataGateway ${gatewayId}'s externalId=${externalId} instead of linking it ` +
          `to a game already in the game catalog: match refused (${match.reason}), game ids=${match.gameIds.join(', ')}`,
      );
      return;
    }

    this.logger.debug(`Created game id=${gameId} externalId=${externalId}`);
  }

  private findGameSource(
    client: Pick<Prisma.TransactionClient, 'gameSource'>,
    gatewayId: string,
    externalId: string,
  ): Promise<StoredGameSource | null> {
    return client.gameSource.findUnique({
      where: { gatewayId_externalId: { gatewayId, externalId } },
      select: {
        id: true,
        baseExternalIds: true,
        worksWithExternalIds: true,
        contentExternalIds: true,
        bundleExternalIds: true,
        crossReferences: { select: { itemId: true, upstream: true } },
        game: {
          select: {
            ...FILLABLE_SCALARS,
            id: true,
            contentType: true,
            gameType: true,
            frozenAt: true,
            gameSources: {
              // A deleted DataGateway can't be imported from, so it would hold
              // the game as its first for good.
              where: { gateway: { is: { deletedAt: null } } },
              select: { id: true },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              take: 1,
            },
          },
        },
      },
    });
  }

  /**
   * Applies the re-import update path to an already-persisted game (skipping
   * frozen rows). The game's first DataGateway updates it, and any other only
   * fills what is empty (#927). The DataGateway link itself takes the base game,
   * works-with, contents and bundle ids and the cross-references either way:
   * they describe the DataGateway's data, not the game's, and the links and the
   * matching of games rest on them (#971, #1392, #1394, #927). They rarely
   * change, so unchanged ones are not written.
   */
  private async applyExistingGameUpdate(
    source: StoredGameSource,
    gameData: GameData,
    gatewayId: string,
  ): Promise<UpsertedGame> {
    const { game } = source;
    const sent = storedLinkIds(gameData);
    const crossReferences = toStoredCrossReferences(gameData.crossReferences);
    const sameReferences = sameCrossReferences(source.crossReferences, crossReferences);
    if (!sameReferences || STORED_LINK_ID_KEYS.some((key) => !sameIds(source[key], sent[key]))) {
      await this.db.gameSource.update({
        where: { gatewayId_externalId: { gatewayId, externalId: gameData.externalId } },
        data: { ...sent, ...(!sameReferences && { crossReferences: { deleteMany: {}, create: crossReferences } }) },
      });
    }

    const isFirstDataGateway = game.gameSources[0]?.id === source.id;
    if (game.frozenAt) {
      this.logger.debug(`Skipped update for frozen game id=${game.id}`);
      return { contentType: game.contentType, gameId: game.id, isFirstDataGateway, isFrozen: true, isNew: false };
    }

    if (!isFirstDataGateway) {
      const contentType = await this.fillGame(game, gameData);
      return { contentType, gameId: game.id, isFirstDataGateway, isFrozen: false, isNew: false };
    }

    // No known type sent writes none. The game keeps its own, which another
    // DataGateway may have filled since this import read the game, so the type
    // it ends up with is the one the write answers (#927).
    const sentType = toDbContentType(gameData.contentType);
    const { contentType } = await this.db.game.update({
      where: { id: game.id },
      data: {
        ...this.buildUpdateInput(gameData),
        contentType: sentType === ContentType.Unknown ? undefined : sentType,
        // A re-import fills a missing game type and never changes one (#1568).
        ...(game.gameType === null && { gameType: toStoredGameType(gameData.gameType) }),
      },
      select: { contentType: true },
    });

    return { contentType, gameId: game.id, isFirstDataGateway, isFrozen: false, isNew: false };
  }

  /**
   * Fills the game's own empty fields, and answers the content type it then has
   * (#927). A missing game type and an unknown content type count as empty.
   *
   * What `game` lacks only says whether there is anything to fill. The first
   * DataGateway can have stored a field since it was read, so the game is read
   * again under its lock, and that answer is the one that counts. An update of
   * the game waits for the lock too, without taking it by name.
   */
  private async fillGame(game: StoredGameSource['game'], gameData: GameData): Promise<ContentType> {
    const scalars = this.buildScalarInput(gameData);
    const sentGameType = toStoredGameType(gameData.gameType);
    const fillingOf = (stored: Pick<StoredGameSource['game'], 'contentType' | 'gameType' | keyof StoredScalars>) => ({
      ...emptyScalarsOnly(stored, scalars),
      ...(stored.gameType === null && sentGameType !== undefined && { gameType: sentGameType }),
      ...(stored.contentType === ContentType.Unknown &&
        scalars.contentType !== ContentType.Unknown && { contentType: scalars.contentType }),
    });

    if (Object.keys(fillingOf(game)).length === 0) {
      return game.contentType;
    }

    return this.db.$transaction(async (tx) => {
      await lockGame(tx, game.id);
      const stored = await tx.game.findUniqueOrThrow({
        where: { id: game.id },
        select: { ...FILLABLE_SCALARS, contentType: true, gameType: true },
      });

      const data = fillingOf(stored);
      if (Object.keys(data).length > 0) {
        await tx.game.update({ where: { id: game.id }, data });
      }

      return data.contentType ?? stored.contentType;
    }, IMPORT_TRANSACTION_OPTIONS);
  }

  /**
   * Upserts all relational data for a game.
   *
   * PlatformGame records are created first (from gameData.platforms) so that
   * downstream upsertReleases can associate GameRelease records with the
   * correct PlatformGame parent. Taxonomy, persons, and DLC are platform-
   * independent: they are resolved in parallel with PlatformGame creation, and
   * then written together.
   *
   * Through a DataGateway that isn't the game's first, only the lists the game
   * has none of are written, and none of a frozen game's. Its missing platform
   * games and releases are added either way, and those the game has are left as
   * they are (#927).
   */
  private async upsertRelations(game: UpsertedGame, gameData: GameData, gatewayId: string): Promise<PlatformGameRef[]> {
    const { gameId } = game;
    const keepExisting = !game.isFirstDataGateway;
    const sent = await this.listsToWrite(game, gameData, gatewayId);

    // PlatformGame must resolve before releases can be associated.
    const [platformGameMap, lists] = await Promise.all([
      this.platform.upsertPlatformGames(gameId, gameData.platforms ?? [], gameData, gatewayId, { keepExisting }),
      this.resolveLists(sent, gatewayId),
    ]);

    await this.writeLists(game, lists, gatewayId);

    // Releases depend on PlatformGame resolution — run after the parallel batch.
    await this.platform.upsertReleases(platformGameMap, gameData.releases ?? [], gatewayId, { keepExisting });

    return Array.from(platformGameMap, ([platformId, platformGameId]) => ({ platformId, platformGameId }));
  }

  /**
   * The lists sent that this import may write: all of them, or those the game
   * has none of (#927). The DLC list counts as none while every DLC the game
   * has is this DataGateway's own, so a later import of it adds what an earlier
   * one couldn't.
   *
   * This saves resolving a list that won't be written. `writeLists` looks
   * again, under the game's lock, and that answer is the one that counts.
   */
  private async listsToWrite(
    { gameId, isFirstDataGateway, isFrozen }: UpsertedGame,
    gameData: GameData,
    gatewayId: string,
  ): Promise<GameLists> {
    const sent: GameLists = {
      artists: gameData.artists ?? [],
      categories: gameData.categories ?? [],
      designers: gameData.designers ?? [],
      dlc: gameData.dlc ?? [],
      families: gameData.families ?? [],
      mechanics: gameData.mechanics ?? [],
      publishers: gameData.publishers ?? [],
    };
    if (isFirstDataGateway) {
      return sent;
    }

    if (isFrozen) {
      return { artists: [], categories: [], designers: [], dlc: [], families: [], mechanics: [], publishers: [] };
    }

    const { _count: held } = await this.db.game.findUniqueOrThrow({
      where: { id: gameId },
      select: {
        _count: {
          select: {
            artists: true,
            categories: true,
            designers: true,
            dlc: { where: { gatewayLinks: { none: { gatewayId } } } },
            families: true,
            mechanics: true,
            publishers: true,
          },
        },
      },
    });

    return {
      artists: held.artists === 0 ? sent.artists : [],
      categories: held.categories === 0 ? sent.categories : [],
      designers: held.designers === 0 ? sent.designers : [],
      dlc: held.dlc === 0 ? sent.dlc : [],
      families: held.families === 0 ? sent.families : [],
      mechanics: held.mechanics === 0 ? sent.mechanics : [],
      publishers: held.publishers === 0 ? sent.publishers : [],
    };
  }

  /**
   * Resolves every entry of every list to its canonical record, before the
   * transaction that writes them.
   */
  private async resolveLists(lists: GameLists, gatewayId: string): Promise<ResolvedLists> {
    const [mechanics, categories, families, designers, artists, publishers, dlc] = await Promise.all([
      this.resolveIds(lists.mechanics, (mechanic) => this.vocabulary.resolveForImport('mechanic', gatewayId, mechanic)),
      this.resolveIds(lists.categories, (category) =>
        this.vocabulary.resolveForImport('category', gatewayId, category),
      ),
      this.resolveIds(this.familyEntries(lists.families, gatewayId), (family) =>
        this.vocabulary.resolveForImport('family', gatewayId, family),
      ),
      this.resolveIds(lists.designers, (designer) => this.persons.upsertDesigner(designer, gatewayId)),
      this.resolveIds(lists.artists, (artist) => this.persons.upsertArtist(artist, gatewayId)),
      this.resolveIds(lists.publishers, (publisher) => this.persons.upsertPublisher(publisher, gatewayId)),
      this.resolveDlc(lists.dlc, gatewayId),
    ]);

    return { artists, categories, designers, dlc, families, mechanics, publishers };
  }

  /**
   * The ids of the records a list's entries resolve to.
   *
   * An item that resolves to null is left out: its vocabulary link is Pending
   * or Ignored. Once the link is settled, a re-import through the game's first
   * DataGateway adds it (#718). One through any other adds it only if the game's
   * list is still empty, since those only fill empty lists (#927).
   */
  private async resolveIds<T>(items: readonly T[], resolveId: (item: T) => Promise<string | null>): Promise<string[]> {
    const resolved = await Promise.all(items.map(resolveId));

    // Two DataGateway entries can resolve to the same record; dedupe so the
    // batch carries no in-statement duplicates.
    return [...new Set(resolved.filter((id): id is string => id !== null))];
  }

  /**
   * A family is a series or a universe, which the DataGateway sends as its
   * kind. One sent without a kind, or with a kind this server doesn't know, is
   * no family: it is skipped with a warning, so a DataGateway sending a topic
   * as a family is found and fixed (#1395).
   */
  private familyEntries(families: GameData['families'], gatewayId: string): FamilyEntry[] {
    return families.flatMap((family): FamilyEntry[] => {
      const kind = toStoredFamilyType(family.kind);
      if (kind === undefined) {
        this.logger.warn(
          `DataGateway ${gatewayId} sent a family without a kind this server knows ` +
            `(externalId='${family.externalId}', name='${family.name}'); skipping it`,
        );
        return [];
      }

      return [{ externalId: family.externalId, name: family.name, kind }];
    });
  }

  /** One at a time, so that two releases don't both create one platform. */
  private async resolveDlc(dlcList: DlcData[], gatewayId: string): Promise<ResolvedDlc[]> {
    const resolved: ResolvedDlc[] = [];

    for (const dlc of dlcList) {
      const releases: ResolvedDlc['releases'] = [];

      // DLC releases — same platform resolution as game releases
      for (const release of dlc.releases ?? []) {
        const platformId = await this.platform.resolvePlatform(release.platform!, gatewayId);
        if (!platformId) {
          // Its platform's link waits for review or was ignored (#718).
          this.logger.debug(`Skipping a release of DLC ${dlc.externalId}: its platform's link isn't Resolved`);
          continue;
        }

        releases.push({
          platformId,
          region: toReleaseRegion(release.localizations),
          releaseDate: toReleaseDate(release.releaseDate),
        });
      }

      resolved.push({ ...dlc, releases });
    }

    return resolved;
  }

  /**
   * Writes a game's lists in one transaction, under the game's lock, so that a
   * list is never left partly written.
   *
   * Two DataGateways can import a new game at the same moment, and the one that
   * only fills can get here before the one that created the game has written
   * anything. So the creator replaces each list it has entries for, which
   * leaves the game as if it had written first. Each join row is nothing but its
   * pair of ids, and `skipDuplicates` makes an insert of one that is there a
   * no-op.
   */
  private async writeLists(game: UpsertedGame, lists: ResolvedLists, gatewayId: string): Promise<void> {
    if (Object.values(lists).every((list) => list.length === 0)) {
      return;
    }

    const { gameId, isFirstDataGateway, isNew } = game;

    await this.db.$transaction(async (tx) => {
      await lockGame(tx, gameId);

      /** One join table: emptied for the creator, left alone when it has rows and this import only fills. */
      const write = async (
        table: {
          count: (args: { where: { gameId: string } }) => PromiseLike<number>;
          deleteMany: (args: { where: { gameId: string } }) => PromiseLike<unknown>;
        },
        ids: string[],
        create: () => PromiseLike<unknown>,
      ) => {
        if (ids.length === 0) {
          return;
        }

        if (isNew) {
          await table.deleteMany({ where: { gameId } });
        } else if (!isFirstDataGateway && (await table.count({ where: { gameId } })) > 0) {
          return;
        }

        await create();
      };

      const { artists, categories, designers, dlc, families, mechanics, publishers } = lists;
      await write(tx.gameMechanic, mechanics, () =>
        tx.gameMechanic.createMany({
          data: mechanics.map((mechanicId) => ({ gameId, mechanicId })),
          skipDuplicates: true,
        }),
      );
      await write(tx.gameCategory, categories, () =>
        tx.gameCategory.createMany({
          data: categories.map((categoryId) => ({ gameId, categoryId })),
          skipDuplicates: true,
        }),
      );
      await write(tx.gameFamily, families, () =>
        tx.gameFamily.createMany({ data: families.map((familyId) => ({ gameId, familyId })), skipDuplicates: true }),
      );
      await write(tx.gameDesigner, designers, () =>
        tx.gameDesigner.createMany({
          data: designers.map((designerId) => ({ gameId, designerId })),
          skipDuplicates: true,
        }),
      );
      await write(tx.gameArtist, artists, () =>
        tx.gameArtist.createMany({ data: artists.map((artistId) => ({ gameId, artistId })), skipDuplicates: true }),
      );
      await write(tx.gamePublisher, publishers, () =>
        tx.gamePublisher.createMany({
          data: publishers.map((publisherId) => ({ gameId, publisherId })),
          skipDuplicates: true,
        }),
      );
      await this.writeDlc(tx, game, dlc, gatewayId);
    }, IMPORT_TRANSACTION_OPTIONS);
  }

  private async writeDlc(
    tx: Prisma.TransactionClient,
    { gameId, isFirstDataGateway, isNew }: UpsertedGame,
    dlcList: ResolvedDlc[],
    gatewayId: string,
  ): Promise<void> {
    if (dlcList.length === 0) {
      return;
    }

    const othersDlc = { gameId, gatewayLinks: { none: { gatewayId } } };
    if (isNew) {
      await tx.gameDlc.deleteMany({ where: othersDlc });
    } else if (!isFirstDataGateway && (await tx.gameDlc.count({ where: othersDlc })) > 0) {
      return;
    }

    for (const dlc of dlcList) {
      const existing = await tx.gameDlcGatewayLink.findUnique({
        where: { gatewayId_externalId: { gatewayId, externalId: dlc.externalId } },
        select: { dlcId: true },
      });

      let dlcId: string;

      if (existing) {
        dlcId = existing.dlcId;
        await tx.gameDlc.update({
          where: { id: dlcId },
          data: { name: dlc.name, description: dlc.description, thumbnail: dlc.thumbnailUrl },
        });
      } else {
        const created = await tx.gameDlc.create({
          data: {
            gameId,
            name: dlc.name,
            description: dlc.description,
            thumbnail: dlc.thumbnailUrl,
            gatewayLinks: {
              create: { gatewayId, externalId: dlc.externalId },
            },
          },
          select: { id: true },
        });
        dlcId = created.id;
      }

      for (const { platformId, region, releaseDate } of dlc.releases) {
        await tx.gameDlcRelease.upsert({
          where: { dlcId_platformId_region: { dlcId, platformId, region } },
          create: { dlcId, platformId, region, releaseDate },
          update: { releaseDate },
        });
      }
    }
  }

  /**
   * The 15 gateway-sourced scalar fields shared by the create and update
   * paths. Kept as one source of truth so a new mapped field can't drift
   * between insert and re-import. Returned as the inferred literal type
   * (plain scalars) so it stays assignable to both GameCreateInput and
   * GameUpdateInput — the only difference between the two paths is
   * `reach`, which is seeded on create but never reset on re-import.
   */
  private buildScalarInput(game: GameData) {
    return {
      title: game.title,
      contentType: toDbContentType(game.contentType),
      description: game.description,
      thumbnail: game.thumbnailUrl,
      image: game.imageUrl,
      publishYear: game.yearPublished,
      minPlayers: game.minPlayers,
      maxPlayers: game.maxPlayers,
      minPlayTime: game.minPlaytime,
      maxPlayTime: game.maxPlaytime,
      minAge: game.minAge,
      complexity: game.complexityWeight ? game.complexityWeight / 1000 : undefined,
      averageRating: game.averageRating,
      bayesRating: game.bayesRating,
      ratingsCount: game.ratingsCount,
    } satisfies ScalarInput;
  }

  private buildCreateInput(game: GameData): Prisma.GameCreateInput {
    return {
      ...this.buildScalarInput(game),
      // Not a scalar both paths share: a re-import only fills it (#1568).
      gameType: toStoredGameType(game.gameType) ?? null,
      reach: Reach.Public,
    };
  }

  private buildUpdateInput(game: GameData): Prisma.GameUpdateInput {
    return this.buildScalarInput(game);
  }
}

/**
 * The game as it's stored: its description and its DLC's are Markdown,
 * converted from the content format its DataGateway declared (#714). Its
 * summary isn't stored.
 */
function inMarkdown(gameData: GameData, contentFormat: ContentFormat | null): GameData {
  return {
    ...gameData,
    description: convertToMarkdown(gameData.description, contentFormat),
    dlc: gameData.dlc?.map((dlc) => ({ ...dlc, description: convertToMarkdown(dlc.description, contentFormat) })),
  };
}

/** A content type with no stored equivalent, UNSPECIFIED included, is stored as unknown. */
function toDbContentType(protoType: string | undefined): ContentType {
  return toStoredContentType(protoType) ?? ContentType.Unknown;
}

/** The id lists a DataGateway link stores, as the DataGateway last sent them (#971, #1392, #1394). */
const STORED_LINK_ID_KEYS = [
  'baseExternalIds',
  'worksWithExternalIds',
  'contentExternalIds',
  'bundleExternalIds',
] as const satisfies readonly (keyof Prisma.GameSourceUncheckedCreateInput)[];

export type StoredLinkIds = Record<(typeof STORED_LINK_ID_KEYS)[number], string[]>;

/** The id lists `gameData` names, each empty when the DataGateway sent none (#971, #1392, #1394). */
function storedLinkIds(gameData: GameData): StoredLinkIds {
  return {
    baseExternalIds: gameData.baseGameExternalIds ?? [],
    worksWithExternalIds: gameData.worksWithExternalIds ?? [],
    contentExternalIds: gameData.contentExternalIds ?? [],
    bundleExternalIds: gameData.bundleExternalIds ?? [],
  };
}

/** True when two id lists hold the same ids in the same order: the order names the primary base game. */
function sameIds(stored: readonly string[] | undefined, sent: readonly string[]): boolean {
  return stored !== undefined && stored.length === sent.length && stored.every((id, index) => id === sent[index]);
}

/** True when two sets of cross-references hold the same ones, in any order: each is in its set once (#927). */
function sameCrossReferences(stored: readonly StoredCrossReference[], sent: readonly StoredCrossReference[]): boolean {
  return (
    stored.length === sent.length &&
    sent.every(({ itemId, upstream }) =>
      stored.some((reference) => reference.itemId === itemId && reference.upstream === upstream),
    )
  );
}
