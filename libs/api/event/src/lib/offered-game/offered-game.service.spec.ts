import { Action, ContentType, EventParticipationStatus, ListKind, Prisma, ResourceType } from '@bge/database';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  batchTransactionCall,
  createMockAbilityService,
  createTestingModuleWithDb,
  MOCK_ACTING_USER_ID,
  paginationQuery,
  unwrapTransaction,
} from '@bge/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { ACTIVE_NOMINATION_STATUSES, lineupStillAhead } from '../attendee/attendance';
import { ATTENDEE_SUMMARY_SELECT } from '../attendee/attendee-summary';
import { ListOfferedGamesQueryDto } from './dto/list-offered-games.query.dto';
import { makeOfferedGameEntry } from './offered-game.fixture';
import { OFFERED_GAME_ORDER, OFFERED_GAME_SELECT } from './offered-game.select';
import { OfferedGameService } from './offered-game.service';
import type { OfferedGameEntry } from './offered-game.types';
import { offeredGamesFilter } from './offered-games.filter';

const COND = { id: 'sentinel-condition' };
const NOW = new Date('2026-11-11T12:00:00Z');

/** A link row as the base-game read returns it: the base game's platform games, among the page's platforms (#1391). */
function baseGameLink(expansionGameId: string, baseGameId: string, basePlatformIds: readonly string[]) {
  return {
    expansionGameId,
    baseGameId,
    baseGame: { platformGames: basePlatformIds.map((platformId) => ({ platformId })) },
  };
}

/** `entry` with its platform game moved to `platformId`, as another platform game of the same game (#1391). */
function onPlatform(entry: OfferedGameEntry, platformId: string): OfferedGameEntry {
  const { platformGame } = entry.collection;

  return {
    ...entry,
    collection: {
      ...entry.collection,
      platformGame: {
        ...platformGame,
        id: `${platformGame.id}-${platformId}`,
        platform: { ...platformGame.platform, id: platformId },
      },
    },
  };
}

describe('OfferedGameService (#1185, #1187)', () => {
  let service: OfferedGameService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let compose: jest.SpyInstance;

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([COND]);

    const ctx = await createTestingModuleWithDb({
      providers: [
        OfferedGameService,
        // The REAL composer, over the mocked ability service, so the where
        // clauses asserted below are the merge the reads actually run.
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(OfferedGameService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');

    unwrapTransaction(db);
    db.gameExpansion.findMany.mockResolvedValue([]);
    db.eventGameNomination.findMany.mockResolvedValue([]);
    db.eventGame.findMany.mockResolvedValue([]);
    // The actor's wishlist is readable, unless a spec says otherwise (#1241).
    db.list.findFirst.mockResolvedValue({ id: 'wishlist-1' } as never);
    db.listEntry.findMany.mockResolvedValue([]);
    db.eventAttendeeGameList.findMany.mockResolvedValue([]);
  });

  afterEach(() => jest.clearAllMocks());

  describe('enrich (#1187)', () => {
    // A link read inside the entry's select would drop a deny-all ceiling and
    // name every base game (#559), so the links are a read of their own, as
    // collection rows read them (#1070).
    it('reads base games once per game, under the live-game read ceiling (#1187)', async () => {
      db.gameExpansion.findMany.mockResolvedValue([baseGameLink('game-exp', 'game-base', ['plat-1'])] as never);

      const enriched = await service.enrich(
        [
          makeOfferedGameEntry('a', 'game-exp', 'att-1', ContentType.Expansion),
          makeOfferedGameEntry('b', 'game-base'),
          makeOfferedGameEntry('c', 'game-exp', 'att-1', ContentType.Expansion),
        ],
        NOW,
      );

      expect(compose).toHaveBeenCalledWith(ResourceType.Game, Action.read, { deletedAt: null });
      expect(db.gameExpansion.findMany).toHaveBeenCalledTimes(1);
      expect(db.gameExpansion.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            expansionGameId: { in: ['game-exp', 'game-base'] },
            baseGame: { is: { deletedAt: null, AND: [COND] } },
          },
        }),
      );
      expect(enriched.map((row) => row.collection.platformGame.game.baseGames)).toEqual([
        [{ gameId: 'game-base', isStandalone: false }],
        [],
        [{ gameId: 'game-base', isStandalone: false }],
      ]);
      expect(enriched.map((row) => row.id)).toEqual(['a', 'b', 'c']);
    });

    // An entry shows one platform game. One add-on offered on two platforms
    // gives two entries, and each lists only the base games with a platform
    // game on its own platform, so the links are keyed by platform game
    // (#1391). The base game's platform games are read on the page's
    // platforms only.
    it('gives each offered platform game the base games on its own platform (#1391)', async () => {
      db.gameExpansion.findMany.mockResolvedValue([baseGameLink('game-exp', 'game-base', ['plat-1'])] as never);

      const enriched = await service.enrich(
        [
          makeOfferedGameEntry('a', 'game-exp', 'att-1', ContentType.Expansion),
          onPlatform(makeOfferedGameEntry('b', 'game-exp', 'att-1', ContentType.Expansion), 'plat-pc'),
        ],
        NOW,
      );

      expect(db.gameExpansion.findMany).toHaveBeenCalledTimes(1);
      expect(db.gameExpansion.findMany.mock.calls[0][0]).toMatchObject({
        where: { expansionGameId: { in: ['game-exp'] } },
        select: {
          baseGame: {
            select: {
              platformGames: { where: { platformId: { in: ['plat-1', 'plat-pc'] } }, select: { platformId: true } },
            },
          },
        },
      });
      expect(enriched.map((row) => [row.id, row.collection.platformGame.game.baseGames])).toEqual([
        ['a', [{ gameId: 'game-base', isStandalone: false }]],
        ['b', []],
      ]);
    });

    // With one platform in view, the add-on's content type is the platform
    // game's own where it has one, else the game's (#1391).
    it("reads isStandalone from the offered platform game's own content type, else the game's (#1391)", async () => {
      db.gameExpansion.findMany.mockResolvedValue([baseGameLink('game-exp', 'game-base', ['plat-1'])] as never);
      const standalone = makeOfferedGameEntry('b', 'game-exp', 'att-1', ContentType.Expansion);
      standalone.collection.platformGame = {
        ...standalone.collection.platformGame,
        id: 'pg-standalone',
        contentType: ContentType.StandaloneExpansion,
      };

      const enriched = await service.enrich(
        [makeOfferedGameEntry('a', 'game-exp', 'att-1', ContentType.Expansion), standalone],
        NOW,
      );

      expect(enriched.map((row) => row.collection.platformGame.game.baseGames)).toEqual([
        [{ gameId: 'game-base', isStandalone: false }],
        [{ gameId: 'game-base', isStandalone: true }],
      ]);
    });

    // The same two facts the take-back's 409 checks, so a client can tell
    // whether Take back would be refused. A `_count` inside the select would
    // escape the ceilings (#559), so each is a top-level read.
    it('counts open nominations and lineup games still ahead, each under its own read ceiling (#1187)', async () => {
      db.eventGameNomination.findMany.mockResolvedValue([{ suppliedFromId: 'a' }, { suppliedFromId: 'a' }] as never);
      db.eventGame.findMany.mockResolvedValue([{ suppliedById: 'a' }] as never);

      const enriched = await service.enrich(
        [makeOfferedGameEntry('a', 'game-1'), makeOfferedGameEntry('b', 'game-2')],
        NOW,
      );

      const nominationScope = { suppliedFromId: { in: ['a', 'b'] }, status: { in: ACTIVE_NOMINATION_STATUSES } };
      const lineupScope = { suppliedById: { in: ['a', 'b'] }, ...lineupStillAhead(NOW) };

      expect(compose).toHaveBeenCalledWith(ResourceType.EventGameNomination, Action.read, nominationScope);
      expect(compose).toHaveBeenCalledWith(ResourceType.EventGame, Action.read, lineupScope);
      expect(db.eventGameNomination.findMany).toHaveBeenCalledWith({
        where: { ...nominationScope, AND: [COND] },
        select: { suppliedFromId: true },
      });
      expect(db.eventGame.findMany).toHaveBeenCalledWith({
        where: { ...lineupScope, AND: [COND] },
        select: { suppliedById: true },
      });
      expect(enriched.map((row) => row.supplies)).toEqual([
        { nominations: 2, lineup: 1 },
        { nominations: 0, lineup: 0 },
      ]);
    });

    // 0 would tell a key holding only read on offered games that nothing names
    // the entry, which it can't know.
    it('answers null, not 0, for a count the caller holds no read on (#1187)', async () => {
      abilityService.getCurrentAccess.mockImplementation(((types: readonly string[]) =>
        Object.fromEntries(
          types.map((type) => [type, { [Action.read]: type === ResourceType.EventGameNomination ? 'none' : 'some' }]),
        )) as never);

      const [row] = await service.enrich([makeOfferedGameEntry('a', 'game-1')], NOW);

      expect(row.supplies).toEqual({ nominations: null, lineup: 0 });
      expect(db.eventGameNomination.findMany).not.toHaveBeenCalled();
      expect(db.eventGame.findMany).toHaveBeenCalledTimes(1);
    });

    // A client shows "a game you want" on an offered game from this flag. It is
    // null, not false, where the actor has no wishlist to read (#1241).
    it("says which offered games are on the acting user's wishlist, null for an actor who cannot read one (#1241)", async () => {
      const entries = [
        makeOfferedGameEntry('a', 'game-1'),
        makeOfferedGameEntry('b', 'game-2'),
        makeOfferedGameEntry('c', 'game-3'),
      ];
      // game-1 is wishlisted as a game, game-2's platform game directly, game-3 not at all.
      db.listEntry.findMany.mockResolvedValue([
        { gameId: 'game-1', platformGameId: null },
        { gameId: null, platformGameId: 'pg-game-2' },
      ] as never);

      const enriched = await service.enrich(entries, NOW);

      expect(enriched.map((row) => row.onWishlist)).toEqual([true, true, false]);
      expect(compose).toHaveBeenCalledWith(ResourceType.List, Action.read, {
        userId: MOCK_ACTING_USER_ID,
        kind: ListKind.Wishlist,
      });
      // The ceiling-composed wishlist read is top-level; the entry read names
      // the wishlist it found by id.
      expect(db.list.findFirst.mock.calls[0][0]?.where).toMatchObject({
        userId: MOCK_ACTING_USER_ID,
        kind: ListKind.Wishlist,
        AND: [COND],
      });
      expect(db.listEntry.findMany).toHaveBeenCalledTimes(1);
      expect(db.listEntry.findMany.mock.calls[0][0]?.where).toMatchObject({ listId: 'wishlist-1' });

      // List read access that doesn't reach the wishlist: a key whose list
      // grant is pinned to one custom list, or a user with no wishlist row.
      db.list.findFirst.mockResolvedValueOnce(null);
      db.listEntry.findMany.mockClear();
      const unreachable = await service.enrich(entries, NOW);
      expect(unreachable.map((row) => row.onWishlist)).toEqual([null, null, null]);
      expect(db.listEntry.findMany).not.toHaveBeenCalled();

      // No list read: an anonymous user, or a key without a list grant.
      db.list.findFirst.mockClear();
      abilityService.getCurrentAccess.mockImplementation(((types: readonly string[]) =>
        Object.fromEntries(
          types.map((type) => [type, { [Action.read]: type === ResourceType.List ? 'none' : 'some' }]),
        )) as never);
      const noListRead = await service.enrich(entries, NOW);
      expect(noListRead.map((row) => row.onWishlist)).toEqual([null, null, null]);

      // No acting user: a plugin, system or external actor.
      abilityService.getCurrentAccess.mockReturnValue({});
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException('not user attributable');
      });
      const noUser = await service.enrich(entries, NOW);
      expect(noUser.map((row) => row.onWishlist)).toEqual([null, null, null]);

      expect(db.list.findFirst).not.toHaveBeenCalled();
      expect(db.listEntry.findMany).not.toHaveBeenCalled();
    });

    it('reads nothing for no entries', async () => {
      await expect(service.enrich([], NOW)).resolves.toEqual([]);

      expect(db.gameExpansion.findMany).not.toHaveBeenCalled();
      expect(db.eventGameNomination.findMany).not.toHaveBeenCalled();
      expect(db.eventGame.findMany).not.toHaveBeenCalled();
    });
  });
  describe('page (#1001, #1187)', () => {
    // A count through any other where, or outside the rows' snapshot, lets
    // `totalPages` promise a page that comes back short (#373, #1187).
    it('reads one page and its total under the offered-games read ceiling, in one REPEATABLE READ transaction', async () => {
      db.eventAttendeeGameList.findMany.mockResolvedValue([makeOfferedGameEntry('a')] as never);
      db.eventAttendeeGameList.count.mockResolvedValue(4);

      const page = await service.page({ attendeeId: 'att-1' }, paginationQuery({ page: 3, limit: 1 }), NOW);

      const where = { attendeeId: 'att-1', AND: [COND] };
      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendeeGameList, Action.read, { attendeeId: 'att-1' });
      expect(db.eventAttendeeGameList.findMany).toHaveBeenCalledWith({
        where,
        select: OFFERED_GAME_SELECT,
        orderBy: OFFERED_GAME_ORDER,
        skip: 2,
        take: 1,
      });
      expect(db.eventAttendeeGameList.count).toHaveBeenCalledWith({ where });
      const { operations, options } = batchTransactionCall(db);
      expect(operations).toHaveLength(2);
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
      expect(page.total).toBe(4);
      expect(page.rows).toEqual([expect.objectContaining({ id: 'a', supplies: { nominations: 0, lineup: 0 } })]);
    });

    // A platform game's own content type is one of its overrides, so an
    // offered game sends it beside its players, play time and images, a value
    // or null (#1391).
    it('sends the game type of an offered game (#1568)', () => {
      expect(OFFERED_GAME_SELECT.collection.select.platformGame.select.game.select).toMatchObject({ gameType: true });
    });

    it("sends the platform game's own content type beside its other overrides (#1391)", () => {
      expect(OFFERED_GAME_SELECT.collection.select.platformGame.select).toMatchObject({
        image: true,
        thumbnail: true,
        minPlayers: true,
        maxPlayers: true,
        minPlayTime: true,
        maxPlayTime: true,
        contentType: true,
      });
    });
  });

  describe('forAttendees (#404)', () => {
    it("groups each attendee's live offered games in title order, an attendee with none mapped to []", async () => {
      db.eventAttendeeGameList.findMany.mockResolvedValue([
        makeOfferedGameEntry('a', 'game-1', 'att-2'),
        makeOfferedGameEntry('b', 'game-2', 'att-1'),
        makeOfferedGameEntry('c', 'game-3', 'att-2'),
      ] as never);

      const games = await service.forAttendees(['att-1', 'att-2', 'att-3'], NOW);

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendeeGameList, Action.read, {
        attendeeId: { in: ['att-1', 'att-2', 'att-3'] },
        removedAt: null,
        collection: { is: { deletedAt: null, productId: null } },
      });
      expect(db.eventAttendeeGameList.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: OFFERED_GAME_SELECT, orderBy: OFFERED_GAME_ORDER }),
      );
      expect([...games].map(([id, rows]) => [id, rows.map((row) => row.id)])).toEqual([
        ['att-1', ['b']],
        ['att-2', ['a', 'c']],
        ['att-3', []],
      ]);
    });

    it('forAttendees leaves out an offer whose collection entry was removed (#1221)', async () => {
      await service.forAttendees(['att-1'], NOW);

      expect(db.eventAttendeeGameList.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ collection: { is: { deletedAt: null, productId: null } } }),
        }),
      );
    });

    it('reads nothing for no attendees', async () => {
      await expect(service.forAttendees([], NOW)).resolves.toEqual(new Map());

      expect(db.eventAttendeeGameList.findMany).not.toHaveBeenCalled();
    });
  });
  describe('listOfferedGames (#1187)', () => {
    const query = (init: Record<string, unknown> = {}) =>
      plainToInstance(ListOfferedGamesQueryDto, { limit: 10, ...init }, { enableImplicitConversion: true });

    /** The attendee read's row, as `ATTENDEE_SUMMARY_SELECT` reads it. */
    const attendee = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      status: EventParticipationStatus.Attending,
      guestName: null,
      user: { id: `user-${id}`, username: `name-${id}`, profile: { displayName: null, avatarUrl: null } },
      ...overrides,
    });

    let page: jest.SpyInstance;

    beforeEach(() => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findMany.mockResolvedValue([]);
      db.eventAttendeeGameList.count.mockResolvedValue(0);
      page = jest.spyOn(service, 'page');
    });

    it('listOfferedGames leaves out an offer whose collection entry was removed (#1221)', async () => {
      await service.listOfferedGames('event-1', query());

      const where = expect.objectContaining({ collection: { is: { deletedAt: null, productId: null } } });
      expect(db.eventAttendeeGameList.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(db.eventAttendeeGameList.count).toHaveBeenCalledWith({ where });
    });

    // Removed entries, and every entry of a removed attendee, leave both the
    // rows and the total; the query's filters are ANDed beside them.
    it("scopes the read to the event's live attendees and live entries, with the filters ANDed", async () => {
      const listed = query({ excludeAttendeeIds: 'att-9', q: 'catan', playerCountMin: '4' });

      await service.listOfferedGames('event-1', listed);

      const scope = {
        removedAt: null,
        collection: { is: { deletedAt: null, productId: null } },
        attendee: { is: { eventId: 'event-1', removedAt: null } },
        AND: offeredGamesFilter(listed),
      };
      expect(page).toHaveBeenCalledWith(scope, listed, expect.any(Date));
      expect(scope.AND).toHaveLength(3);
      expect(db.eventAttendeeGameList.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ...scope, AND: [...offeredGamesFilter(listed), COND] },
          skip: 0,
          take: 10,
        }),
      );
    });

    // In the entry's select, the attendee's name and avatar would reach a key
    // holding only read on offered games (#404, #559).
    it("reads the page's attendees once, under the attendee read ceiling (#1187)", async () => {
      db.eventAttendeeGameList.findMany.mockResolvedValue([
        makeOfferedGameEntry('a', 'game-1', 'att-1'),
        makeOfferedGameEntry('b', 'game-2', 'att-2'),
        makeOfferedGameEntry('c', 'game-3', 'att-1'),
      ] as never);
      db.eventAttendeeGameList.count.mockResolvedValue(3);
      db.eventAttendee.findMany.mockResolvedValue([attendee('att-1')] as never);

      const listed = await service.listOfferedGames('event-1', query());

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, { id: { in: ['att-1', 'att-2'] } });
      expect(db.eventAttendee.findMany).toHaveBeenCalledTimes(1);
      expect(db.eventAttendee.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['att-1', 'att-2'] }, AND: [COND] },
        select: ATTENDEE_SUMMARY_SELECT,
      });
      expect(listed.total).toBe(3);
      expect(listed.rows.map((row) => [row.id, row.attendeeId, row.attendee?.id ?? null])).toEqual([
        ['a', 'att-1', 'att-1'],
        ['b', 'att-2', null],
        ['c', 'att-1', 'att-1'],
      ]);
    });

    // Not attending is an answer an attendee can change; their games stay on
    // their list, and the row says why they can't be nominated.
    it('keeps an attendee answering Not attending, with their status', async () => {
      db.eventAttendeeGameList.findMany.mockResolvedValue([makeOfferedGameEntry('a', 'game-1', 'att-1')] as never);
      db.eventAttendee.findMany.mockResolvedValue([
        attendee('att-1', { status: EventParticipationStatus.NotAttending }),
      ] as never);

      const listed = await service.listOfferedGames('event-1', query());

      expect(JSON.stringify(page.mock.calls[0][0])).not.toContain('status');
      expect(listed.rows[0].attendee?.status).toBe(EventParticipationStatus.NotAttending);
    });

    it("answers 404 for an event that doesn't exist, before reading", async () => {
      db.event.count.mockResolvedValue(0);

      await expect(service.listOfferedGames('missing', query())).rejects.toThrow(NotFoundException);
      expect(db.eventAttendeeGameList.findMany).not.toHaveBeenCalled();
      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
    });

    it('reads no attendee for an empty page', async () => {
      await expect(service.listOfferedGames('event-1', query())).resolves.toEqual({ rows: [], total: 0 });

      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
    });
  });
});
