import { ADD_ON_CONTENT_TYPES, ContentType, DatabaseService, isPrismaUniqueConstraintError } from '@bge/database';
import { Injectable, Logger } from '@nestjs/common';

/** The choices of an import request that bear on one game's base game links (#122). */
export interface ImportChoices {
  /**
   * The requested games of the import batch the game was chosen with, as an
   * expansion. Linked only when the DataGateway names no base game (#971).
   */
  fallbackBaseExternalIds?: readonly string[];
}

export interface LinkBaseGamesInput extends ImportChoices {
  /** Every base game its DataGateway names for it, primary first. */
  baseExternalIds: string[];

  /** The game's content type, as stored. */
  contentType: ContentType;

  /** The game's external id on `gatewayId`. */
  externalId: string;

  /** The game just imported. */
  gameId: string;

  gatewayId: string;
}

/** Requested games of an import batch and expansions chosen with them, by external id on `gatewayId`. */
export interface LinkChosenInput {
  /** The requested games. Every one of them chose every expansion listed. */
  baseExternalIds: readonly string[];

  /** Expansions the batch has imported already. */
  expansionExternalIds: readonly string[];

  gatewayId: string;
}

/** An add-on and a base game it is linked to. */
export interface AddOnLink {
  baseGameId: string;
  expansionGameId: string;
}

export interface LinkBaseGamesResult {
  /** The base games the game is now linked to, in the order its DataGateway named them. */
  baseGameIds: string[];

  /**
   * The external id of the base game to add to the import batch: the first
   * one named, when the game needs a base game and none of those named is in
   * the game catalog.
   */
  baseGameToAdd?: string;

  /**
   * True when the game is an add-on that has a base game: linked to one,
   * missing the one it needs, or chosen with a requested game. A game of any other content type is not an
   * expansion and gets no add-on link (#971, #1391).
   */
  isExpansion: boolean;
}

/**
 * The content types that are played with a base game, so an import of one
 * whose base game is missing adds it. A standalone expansion is linked to a
 * base game that is in the game catalog but never adds one. A game that is not
 * an add-on gets no add-on link at all, as `link()` says (#971, #1391). Only an
 * add-on adds a base game, so a content type here that is not in
 * `ADD_ON_CONTENT_TYPES` adds nothing.
 */
const NEEDS_BASE_GAME: ReadonlySet<ContentType> = new Set([ContentType.Expansion, ContentType.DLC, ContentType.Mod]);

/**
 * Links an imported game to its base games, and the add-ons already in the
 * game catalog to it (#971).
 */
@Injectable()
export class BaseGameLinkService {
  private readonly logger = new Logger(BaseGameLinkService.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Links the game both ways: to the base games its DataGateway names that
   * are in the game catalog, and from the games in the catalog whose
   * DataGateway links name it as their base game.
   *
   * A race between an add-on and its base game can't miss the link. Each
   * import commits its own DataGateway link, base game ids included, before
   * it looks for the other side, so whichever of the two looks second finds
   * the first. When both look at once, both write the same link, and the one
   * that loses the unique constraint counts it as made.
   *
   * An expansion whose DataGateway names no base game looks for the requested
   * games it was chosen with instead. `linkChosen` makes the links to those
   * stored after it (#122).
   */
  async link(input: LinkBaseGamesInput): Promise<LinkBaseGamesResult> {
    const named = this.namedBaseGames(input);
    // Only an add-on gets an add-on link to its base games. A remake,
    // remaster, port, expanded edition or bundle names its original on
    // `GameSource.baseExternalIds` alone, for #658 (#1391).
    const isAddOn = ADD_ON_CONTENT_TYPES.has(input.contentType);
    // Independent: one reads the base games' DataGateway links, the other the add-ons'.
    const [baseGameIds] = await Promise.all([
      this.linkToBaseGames(input, named.externalIds, isAddOn),
      this.linkAddOns(input),
    ]);

    const needsOne =
      isAddOn && named.fromDataGateway && baseGameIds.length === 0 && NEEDS_BASE_GAME.has(input.contentType);
    const baseGameToAdd = needsOne ? named.externalIds[0] : undefined;
    // A game of an add-on content type with a base game is an expansion to
    // the import's events, notifications and game watches; a game of any
    // other content type is not, and gets no add-on link (#971, #658, #1391).
    // An add-on whose base game is being imported counts already, whether it is
    // being added or is a requested game that chose this one: the base game's
    // own import makes the link, after this game's events fired. So the answer
    // never depends on which of the two is stored first (#122).
    const isChosen = !named.fromDataGateway && named.externalIds.length > 0;
    const isExpansion = isAddOn && (baseGameIds.length > 0 || baseGameToAdd !== undefined || isChosen);

    return baseGameToAdd ? { baseGameIds, baseGameToAdd, isExpansion } : { baseGameIds, isExpansion };
  }

  /**
   * Links expansions to requested games that chose them, for each two that are
   * both in the game catalog, unless the expansion's DataGateway link names a
   * base game (#122).
   *
   * Only for expansions the import batch has imported. A link stored by an
   * earlier import can name no base game where the DataGateway now names one,
   * and nothing takes a wrong add-on link away again (#1178).
   *
   * Answers the links between them, those that were there already included.
   */
  async linkChosen({ baseExternalIds, expansionExternalIds, gatewayId }: LinkChosenInput): Promise<AddOnLink[]> {
    const [bases, expansions] = await Promise.all([
      this.db.gameSource.findMany({
        where: { gatewayId, externalId: { in: [...baseExternalIds] } },
        select: { gameId: true },
      }),
      this.db.gameSource.findMany({
        where: {
          gatewayId,
          externalId: { in: [...expansionExternalIds] },
          game: { is: { contentType: { in: [...ADD_ON_CONTENT_TYPES] } } },
        },
        select: { baseExternalIds: true, externalId: true, gameId: true },
      }),
    ]);
    const withoutBaseGame = expansions.filter(
      (expansion) => otherGames(expansion.baseExternalIds, expansion.externalId).length === 0,
    );

    const links = bases.flatMap((base) =>
      withoutBaseGame
        .filter((expansion) => expansion.gameId !== base.gameId)
        .map((expansion) => ({ baseGameId: base.gameId, expansionGameId: expansion.gameId })),
    );

    await Promise.all(links.map(({ baseGameId, expansionGameId }) => this.linkPair(baseGameId, expansionGameId)));

    return links;
  }

  /**
   * The base games an add-on is linked to in the game catalog, oldest link
   * first, whichever import made the links (#2069). None for a game of another
   * content type: one that moved off the add-on content types can keep a link
   * its DataGateway doesn't name, and is no expansion for it (#1391).
   */
  async baseGamesOf(gameId: string): Promise<string[]> {
    const links = await this.db.gameExpansion.findMany({
      where: {
        expansionGameId: gameId,
        expansionGame: { is: { contentType: { in: [...ADD_ON_CONTENT_TYPES] } } },
      },
      select: { baseGameId: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    return links.map(({ baseGameId }) => baseGameId);
  }

  /**
   * The base games to look for: those the DataGateway names, leaving out the
   * game itself, or else the requested games it was chosen with. A DataGateway
   * that names other base games decides; the requested games are not linked
   * then (#971).
   */
  private namedBaseGames(input: LinkBaseGamesInput): { externalIds: string[]; fromDataGateway: boolean } {
    const fromDataGateway = otherGames(input.baseExternalIds, input.externalId);
    if (fromDataGateway.length > 0) {
      return { externalIds: fromDataGateway, fromDataGateway: true };
    }

    return { externalIds: otherGames(input.fallbackBaseExternalIds ?? [], input.externalId), fromDataGateway: false };
  }

  /**
   * The game's links to the base games named for it that are in the game
   * catalog. An add-on is linked to each. A game of any other content type
   * has those links removed instead, so a re-import that moves a game off the
   * add-on content types leaves it no add-on link to them (#1391). Its links
   * to base games not named here are left alone: nothing records which
   * DataGateway made a link (#1178).
   */
  private async linkToBaseGames(input: LinkBaseGamesInput, externalIds: string[], isAddOn: boolean): Promise<string[]> {
    if (externalIds.length === 0) {
      return [];
    }

    const sources = await this.db.gameSource.findMany({
      where: { gatewayId: input.gatewayId, externalId: { in: externalIds } },
      select: { externalId: true, gameId: true },
    });

    const gameIdOf = new Map(sources.map((source) => [source.externalId, source.gameId]));
    const baseGameIds = [
      ...new Set(
        externalIds
          .map((externalId) => gameIdOf.get(externalId))
          .filter((gameId): gameId is string => gameId !== undefined && gameId !== input.gameId),
      ),
    ];

    if (!isAddOn) {
      if (baseGameIds.length > 0) {
        await this.db.gameExpansion.deleteMany({
          where: { expansionGameId: input.gameId, baseGameId: { in: baseGameIds } },
        });
      }

      return [];
    }

    await Promise.all(baseGameIds.map((baseGameId) => this.linkPair(baseGameId, input.gameId)));

    return baseGameIds;
  }

  /**
   * Links the add-ons in the game catalog whose DataGateway links name this
   * game as their base game. A game of any other content type that names it
   * is not an add-on and gets no link (#1391). Runs for every game, since a
   * bundle is a base game for the add-ons that name it.
   */
  private async linkAddOns(input: LinkBaseGamesInput): Promise<void> {
    const addOns = await this.db.gameSource.findMany({
      where: {
        gatewayId: input.gatewayId,
        baseExternalIds: { has: input.externalId },
        gameId: { not: input.gameId },
        game: { is: { contentType: { in: [...ADD_ON_CONTENT_TYPES] } } },
      },
      select: { gameId: true },
    });

    await Promise.all(addOns.map((addOn) => this.linkPair(input.gameId, addOn.gameId)));
  }

  /**
   * Writes one add-on link. It has no kind of its own: the add-on's content
   * type is its kind, so the write names the pair alone (#1391). Another
   * import may write the same link first (see `link`), and losing that race
   * leaves the link made.
   */
  private async linkPair(baseGameId: string, expansionGameId: string): Promise<void> {
    try {
      await this.db.gameExpansion.upsert({
        where: { baseGameId_expansionGameId: { baseGameId, expansionGameId } },
        create: { baseGameId, expansionGameId },
        update: {},
      });
    } catch (error) {
      if (!isPrismaUniqueConstraintError(error)) {
        throw error;
      }

      this.logger.debug(`Base game link ${baseGameId} ← ${expansionGameId} was made by another import`);
    }
  }
}

/** The ids, each once, without the game's own: a DataGateway can list a game as its own base game. */
function otherGames(externalIds: readonly string[], ownExternalId: string): string[] {
  return [...new Set(externalIds)].filter((id) => id !== ownExternalId);
}
