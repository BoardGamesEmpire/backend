import { actorUserId, AuditContextService } from '@bge/actor-context';
import { GatewayCoordinatorClientService } from '@bge/coordinator';
import type { Prisma } from '@bge/database';
import { Action, DatabaseService, ResourceType } from '@bge/database';
import type { DataGatewayLink } from '@bge/game';
import { gameListScope, GameService } from '@bge/game';
import { toStoredFamilyType, toStoredGameType } from '@bge/gateway-registry';
import type { I18nPath } from '@bge/i18n';
import { LocaleResolutionService, searchLanguageTag, t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { AbilityService, everyAbilityCan, resolveScopeSubjectId, ScopeComposer } from '@bge/permissions';
import type { CoordinatorFetchGameResponse, SearchGameResult } from '@boardgamesempire/proto-gateway';
import { ResultStatus } from '@boardgamesempire/proto-gateway';
import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { defer, forkJoin, from, merge, Observable, of, timer } from 'rxjs';
import { catchError, defaultIfEmpty, map, mergeMap, takeUntil, tap, toArray } from 'rxjs/operators';
import { framesByDeadline } from './coordinator-frames';
import type { ExpansionsQueryDto } from './dto/expansions-query.dto';
import type { FamiliesQueryDto } from './dto/families-query.dto';
import type { FamiliesResponseDto, FamilyAnswerDto, FamilyHeaderDto } from './dto/families-response.dto';
import type { WsGameSearchResult } from './dto/search-outbound.dto';
import type { SearchQueryDto } from './dto/search-query.dto';
import type { GameSearchResponseDto, SearchResponseDto } from './dto/search-response.dto';
import { errorKind } from './error-kind';
import type { SearchGamesResponse } from './interfaces';
import type { GameSearchFilter } from './search-filter';
import { localFilterConditions, resolveGameTypeFilter, toProtoSearchFilter } from './search-filter';

/**
 * Marks a `where` as {@link GameSearchService.localSearchScope}'s. Declared and
 * never present at runtime, like the catalog's `checkedAgainstSubject`: its one
 * job is that {@link GameSearchService.queryLocalGames} cannot be handed a
 * `where` built anywhere else. Neither the lint rule nor the list guard sees
 * that call, and `{}` would read every game, private and deleted alike (#472).
 */
declare const composedForLocalSearch: unique symbol;

/** The `where` a local title search reads within. Only {@link GameSearchService.localSearchScope} makes one. */
export type LocalSearchScope = Prisma.GameWhereInput & { readonly [composedForLocalSearch]: true };

/** How long a REST answer that asks the DataGateways waits for them, as search does. */
export const DATA_GATEWAY_DEADLINE_MS = 15_000;

/**
 * How many of a game's families are asked for at once (#1450). A plugin
 * DataGateway can send dozens, and each is an upstream call.
 */
const FAMILY_CONCURRENCY = 4;

/**
 * The families a game's families answer lists, or, when the game couldn't be
 * read, the DataGateway's status for the answer's top level (#1450).
 */
type GameFamilies =
  | {
      /** The game whose families these are, left out of their rows; none on the family-id way in. */
      excludedExternalId?: string;

      families: FamilyHeaderDto[];
    }
  | { status: Pick<FamiliesResponseDto, 'errors' | 'rateLimitedSources' | 'unavailableSources'> };

@Injectable()
export class GameSearchService {
  private readonly logger = new Logger(GameSearchService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly coordinator: GatewayCoordinatorClientService,
    private readonly ability: AbilityService,
    private readonly scopeComposer: ScopeComposer,
    private readonly gameService: GameService,
    private readonly auditContext: AuditContextService,
    private readonly localeResolution: LocaleResolutionService,
  ) {}

  search(dto: SearchQueryDto): Observable<GameSearchResponseDto> {
    const correlationId = crypto.randomUUID();

    // All checked here, outside each half's catchError: a refusal must not
    // come back as "no games found".
    if (dto.includeExternal !== false) {
      this.assertMayAskDataGateways();
    }

    // Checked even when the DataGateways aren't asked, so a bad one is refused
    // either way (#39).
    const requestedLanguage = searchLanguageTag(dto.searchLanguage);

    const local$ = dto.includeLocal !== false ? this.searchLocal(dto, this.localSearchScope()) : of([]);
    const external$ =
      dto.includeExternal !== false ? this.searchExternal(correlationId, dto, requestedLanguage) : of(null);

    return forkJoin({ local: local$, external: external$ }).pipe(
      map(({ local, external }) => {
        const response = this.buildResponse(correlationId, local ?? [], external);
        const errors: SearchResponseDto['errors'] = {
          ...response.errors,
          ...(local === null && { local: { message: t('errors.game_search.local_failed') } }),
          ...(external?.failed && { coordinator: { message: t('errors.game_search.external_failed') } }),
        };

        return {
          ...response,
          ...(Object.keys(errors).length > 0 && { errors }),
          filter: resolveGameTypeFilter(dto),
        };
      }),
    );
  }

  /**
   * A base game's expansions at its DataGateways (#1067), in search's
   * response shape. The base game is named by a DataGateway and its external
   * ID there, or by its ID on this server, which stands for each of its
   * DataGateway links. A game with none answers an empty result.
   *
   * The refusals are synchronous, as search's are, so none comes back as "no
   * expansions": an actor who may not ask the DataGateways, a search language
   * that is no language tag, and a request that names the base game both ways
   * or neither. Reading the game's links answers 404 or 403 as
   * `GET /games/:id` does, uncaught for the same reason.
   */
  fetchExpansions(dto: ExpansionsQueryDto): Observable<SearchResponseDto> {
    this.assertMayAskDataGateways();

    const requestedLanguage = searchLanguageTag(dto.searchLanguage);
    const links$ = this.expansionsBaseGameLinks(dto);
    const correlationId = crypto.randomUUID();

    return links$.pipe(
      mergeMap((links) =>
        links.length === 0
          ? of<SearchGamesResponse>({ correlationId, results: [] })
          : this.fetchExternalExpansions(correlationId, links, requestedLanguage),
      ),
      map((external) => this.buildResponse(correlationId, [], external)),
    );
  }

  /**
   * The games in a DataGateway search result's families, a page of each
   * (#1450). The families are named at the DataGateway `gatewayId` names, by
   * a game's external ID there, whose families are each listed in the order
   * the DataGateway sends them, or by one family's external ID.
   *
   * The refusals are synchronous, as search's are, so none comes back as "no
   * families": an actor who may not ask the DataGateways, a search language
   * that is no language tag, and a request that names the families both ways
   * or neither.
   *
   * One 15-second deadline covers the whole answer, reading the user's
   * preferred language and the game included. A game still being read then
   * answers no families with the DataGateway unavailable at the top level, so
   * it doesn't read as a game with none. A family still being listed then
   * answers unavailable on its own entry, keeping the rows it sent.
   */
  fetchFamilies(dto: FamiliesQueryDto): Observable<FamiliesResponseDto> {
    this.assertMayAskDataGateways();

    const requestedLanguage = searchLanguageTag(dto.searchLanguage);

    // A field sent as JSON null counts as left out, as one never sent does.
    const { gatewayId, externalId, familyExternalId } = dto;
    let named: { externalId: string } | { familyExternalId: string } | undefined;
    if (externalId != null && familyExternalId == null) {
      named = { externalId };
    } else if (familyExternalId != null && externalId == null) {
      named = { familyExternalId };
    }

    if (named === undefined) {
      throw new BadRequestException(t('errors.game_search.families_target_exactly_one'));
    }

    const correlationId = crypto.randomUUID();

    return defer(() => {
      // One instant every stage stops at. A timer per stage would restart the
      // clock after the game is read, and the answer could take up to 30 s.
      const deadline = new Date(Date.now() + DATA_GATEWAY_DEADLINE_MS);

      // Read once, so the game and each of its families are asked for in one
      // language, and awaited by each stage within its own deadline (#39).
      const language = this.languageToAskIn(requestedLanguage);

      const gameFamilies$: Observable<GameFamilies> =
        'familyExternalId' in named
          ? of({ families: [{ externalId: named.familyExternalId }] })
          : this.gameFamilies(correlationId, gatewayId, named.externalId, language, deadline);

      return gameFamilies$.pipe(
        mergeMap((answer) => {
          if ('status' in answer) {
            return of<FamiliesResponseDto>({ correlationId, families: [], ...answer.status });
          }

          return from(answer.families.map((family, index) => ({ family, index }))).pipe(
            mergeMap(
              ({ family, index }) =>
                this.familyAnswer(correlationId, dto, family, answer.excludedExternalId, language, deadline).pipe(
                  map((entry) => ({ entry, index })),
                ),
              FAMILY_CONCURRENCY,
            ),
            toArray(),
            map((entries): FamiliesResponseDto => ({
              correlationId,
              families: entries.sort((a, b) => a.index - b.index).map(({ entry }) => entry),
            })),
          );
        }),
      );
    });
  }

  /**
   * The `where` a local title search reads within: the set
   * {@link gameListScope} names, clipped by the acting user's ceiling.
   * It is the set `GET /games` lists (#513).
   *
   * Synchronous, and each transport calls it before its search begins, for
   * the same reason: a refusal here is an authorization failure. Built inside
   * the search, it would come back as "no games found" over REST, and as a
   * failed local search over WebSocket.
   *
   * `resolveScopeSubjectId` refuses `plugin`, `system` and `external` actors:
   * half the scope is the caller's own games, which has no meaning without a
   * user. PROVISIONAL — #395.
   */
  localSearchScope(): LocalSearchScope {
    const userId = resolveScopeSubjectId(this.ability);

    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- LocalSearchScope's brand is declared and never present at runtime; this is the one place that mints it (#472)
    return this.scopeComposer.compose(ResourceType.Game, Action.read, gameListScope(userId)) as LocalSearchScope;
  }

  /**
   * Refuses an actor who may not ask the DataGateways (#1076). Asking them
   * sends the query upstream on the server's credentials, so it takes
   * `read:data_gateway:search`, which every signed-in user holds and an
   * anonymous user does not. Like {@link localSearchScope}, each transport
   * calls it before its search begins, whenever the DataGateways are asked
   * for, which they are unless `includeExternal` is `false`.
   *
   * Every primed ability must allow it, so an API key and its owner are
   * checked together, as `PoliciesGuard` checks them (`everyAbilityCan`).
   *
   * `refusal` names what the message says is unavailable, for a caller that
   * isn't searching games (#1574).
   */
  assertMayAskDataGateways(refusal: I18nPath = 'errors.game_search.data_gateways_forbidden'): void {
    if (!everyAbilityCan(this.ability.getCurrentAbilities(), Action.read, ResourceType.DataGatewaySearch)) {
      throw new ForbiddenException(t(refusal));
    }
  }

  /**
   * The language to ask the DataGateways in: the one the request names, else
   * the acting user's preferred language, else none (#39). `requested` is
   * what `searchLanguageTag` answered for the request.
   *
   * Read from the actor rather than with `getActingUserId()`, which refuses an
   * actor with no user behind it: one that may ask the DataGateways is
   * answered, in no language of its own.
   */
  async languageToAskIn(requested: string | undefined): Promise<string | undefined> {
    if (requested !== undefined) {
      return requested;
    }

    const actor = this.auditContext.getActor();
    const userId = actor && actorUserId(actor);
    if (!userId) {
      return undefined;
    }

    return (await this.localeResolution.storedLanguage(userId)) ?? undefined;
  }

  /** The game catalog's page, or null when it couldn't be read. */
  private searchLocal(dto: SearchQueryDto, scope: LocalSearchScope): Observable<WsGameSearchResult[] | null> {
    return from(this.queryLocalGames(dto.query, scope, dto.pageSize, dto.offset, dto)).pipe(
      catchError((err) => {
        this.logger.error(`Local search failed: ${errorKind(err)}`);
        return of(null);
      }),
    );
  }

  /**
   * Runs the local-DB title search and maps each row into a WsGameSearchResult.
   * Shared by the REST search path ({@link searchLocal}) and the WS
   * GameSearchGateway so the query/select and row→DTO mapping live in one place.
   * Rejects on DB error; callers decide how to surface it (REST lists `local` in
   * `errors`, WS emits a SearchError frame).
   *
   * `scope` is the caller's {@link localSearchScope}, and it is required
   * rather than built here so that a refusal to build it never reaches the
   * callers' failure handling. Its type admits nothing else
   * ({@link LocalSearchScope}): without it a title search reads every private
   * game (#472).
   *
   * `limit` and `offset` are required too: each caller passes its DTO's
   * resolved `pageSize` and `offset`, so the default page size is the DTO's,
   * not a fallback here (#403). So is `filter`, each caller's DTO, which the
   * local half honors as the DataGateways' results do (#713).
   */
  async queryLocalGames(
    query: string,
    scope: LocalSearchScope,
    limit: number,
    offset: number,
    filter: GameSearchFilter,
  ): Promise<WsGameSearchResult[]> {
    // Not the search text: an Admin can follow this line (#876).
    this.logger.debug(`Performing local search with limit=${limit} and offset=${offset}`);

    const games = await this.db.game.findMany({
      where: {
        AND: [scope, { title: { contains: query, mode: 'insensitive' } }, ...localFilterConditions(filter)],
      },

      take: limit,
      skip: offset,

      select: {
        id: true,
        title: true,
        contentType: true,
        gameType: true,
        publishYear: true,
        thumbnail: true,
        averageRating: true,
        minPlayers: true,
        maxPlayers: true,
        minPlayTime: true,
        maxPlayTime: true,

        // The oldest link's, so the address shown stays the same when another
        // DataGateway links the game (#927).
        gameSources: {
          select: { sourceUrl: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 1,
        },

        platformGames: {
          select: {
            id: true,

            platform: {
              select: {
                id: true,
                name: true,
                abbreviation: true,
                platformType: true,

                gatewayLinks: {
                  select: {
                    gatewayId: true,
                    externalId: true,
                  },
                },
              },
            },

            releases: {
              select: {
                region: true,
                releaseDate: true,
                status: true,

                languages: {
                  select: {
                    languageTag: {
                      select: {
                        tag: true,
                        name: true,
                        language: {
                          select: {
                            iso6393: true,
                            iso6391: true,
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    return games.map((game): WsGameSearchResult => ({
      entity: 'game',
      externalId: game.id,
      title: game.title,
      contentType: game.contentType,
      gameType: game.gameType,
      yearPublished: game.publishYear ?? undefined,
      thumbnailUrl: game.thumbnail || undefined,
      sourceUrl: game.gameSources?.[0]?.sourceUrl || undefined,
      averageRating: game.averageRating ?? undefined,
      minPlayers: game.minPlayers ?? undefined,
      maxPlayers: game.maxPlayers ?? undefined,
      minPlayTime: game.minPlayTime ?? undefined,
      maxPlayTime: game.maxPlayTime ?? undefined,
      baseGameExternalIds: [],
      inSystem: true,
      gameId: game.id,

      platforms: game.platformGames?.map((pg) => ({
        externalId: pg.platform.id,
        name: pg.platform.name,
        abbreviation: pg.platform.abbreviation ?? undefined,
        platformType: pg.platform.platformType.toString(),
      })),

      availableReleases: game.platformGames?.flatMap((pg) =>
        pg.releases.map((r) => ({
          externalId: pg.platform.id,
          platform: {
            externalId: pg.platform.gatewayLinks[0]?.externalId || undefined,
            name: pg.platform.name,
            abbreviation: pg.platform.abbreviation ?? undefined,
            platformType: pg.platform.platformType.toString(),
          },

          status: r.status,
          releaseDate: r.releaseDate?.toISOString().split('T')[0] ?? undefined,
          languages: r.languages.map((l) => ({
            tag: l.languageTag.tag,
            iso6393: l.languageTag.language.iso6393,
            iso6391: l.languageTag.language.iso6391 ?? undefined,
            name: l.languageTag.name,
          })),
        })),
      ),
    }));
  }

  private searchExternal(
    correlationId: string,
    dto: SearchQueryDto,
    requestedLanguage: string | undefined,
  ): Observable<SearchGamesResponse> {
    const call$ = defer(() => this.languageToAskIn(requestedLanguage)).pipe(
      mergeMap((searchLanguage) =>
        this.coordinator.searchGames({
          correlationId,
          query: dto.query,
          gatewayIds: dto.gatewayIds ?? [],
          limit: dto.limit,
          offset: dto.offset,
          searchLanguage,
          filter: toProtoSearchFilter(dto),
        }),
      ),
    );

    return framesByDeadline(call$, DATA_GATEWAY_DEADLINE_MS, (err) =>
      this.logger.error(`External search failed: ${errorKind(err)}`),
    ).pipe(map(({ failed, frames }) => ({ correlationId, failed, results: frames })));
  }

  /**
   * The DataGateway links to ask for the base game's expansions: the one the
   * request names, or each of the game's. Throws a 400, synchronously, unless
   * the base game is named exactly one way. A field sent as JSON null counts
   * as left out, as one never sent does.
   */
  private expansionsBaseGameLinks({
    gatewayId,
    externalId,
    gameId,
  }: ExpansionsQueryDto): Observable<DataGatewayLink[]> {
    if (gameId != null && gatewayId == null && externalId == null) {
      return defer(() => this.gameService.readDataGatewayLinks(gameId));
    }

    if (gatewayId != null && externalId != null && gameId == null) {
      return of([{ gatewayId, externalId }]);
    }

    throw new BadRequestException(t('errors.game_search.expansions_target_exactly_one'));
  }

  /**
   * Asks the coordinator once per DataGateway link, and stops at 15 s, as
   * REST search does. A link whose call fails answers its DataGateway as
   * unavailable, its detail logged, so the other links' rows still arrive and
   * the failure doesn't read as "no expansions". So does a link still being
   * answered at 15 s: the rows it sent are kept, but its list isn't whole.
   * Two links on one DataGateway can list the same expansion, or both answer
   * it unavailable: each row and each status is kept once per DataGateway.
   */
  private fetchExternalExpansions(
    correlationId: string,
    links: DataGatewayLink[],
    requestedLanguage: string | undefined,
  ): Observable<SearchGamesResponse> {
    return defer(() => {
      // The links whose coordinator call ended before the deadline.
      const finished = new Set<number>();

      // Read once, so every link is asked in one language (#39).
      const language = this.languageToAskIn(requestedLanguage);

      const perLink = links.map(({ gatewayId, externalId }, index) =>
        from(language).pipe(
          mergeMap((searchLanguage) =>
            this.coordinator.fetchExpansions({ correlationId, gatewayId, baseExternalId: externalId, searchLanguage }),
          ),
          catchError((err) => {
            logFailure(this.logger, `Expansions fetch failed for DataGateway ${gatewayId}`, err);
            return of<SearchGameResult>({ correlationId, gatewayId, status: ResultStatus.RESULT_STATUS_UNAVAILABLE });
          }),
          tap({ complete: () => finished.add(index) }),
        ),
      );

      return merge(...perLink).pipe(
        takeUntil(timer(15000)),
        toArray(),
        map<SearchGameResult[], SearchGamesResponse>((results) => {
          const unfinished = links
            .filter((_, index) => !finished.has(index))
            .map(({ gatewayId }): SearchGameResult => {
              this.logger.warn(`Expansions fetch for DataGateway ${gatewayId} didn't finish within 15 s`);
              return { correlationId, gatewayId, status: ResultStatus.RESULT_STATUS_UNAVAILABLE };
            });

          return { correlationId, results: oncePerDataGateway([...results, ...unfinished]) };
        }),
      );
    });
  }

  /**
   * The families of the game `externalId` names at the DataGateway, read with
   * FetchGame and stopped at `deadline` (#1450). Only series and universes
   * are listed, each family once, as the DataGateway first sent it; a
   * DataGateway sends no other kind (#1395), but a plugin one may send a
   * family twice. A game the DataGateway doesn't have has no families. One it
   * couldn't read, the coordinator failing or the deadline passing included,
   * answers its status instead, so the families aren't taken for none.
   *
   * The game's own row is left out of its families by the external ID the
   * DataGateway sent for it, or the one asked when it sent none: a plugin
   * DataGateway may take an ID that isn't its canonical one.
   */
  private gameFamilies(
    correlationId: string,
    gatewayId: string,
    externalId: string,
    language: Promise<string | undefined>,
    deadline: Date,
  ): Observable<GameFamilies> {
    const unavailable: GameFamilies = { status: { unavailableSources: [gatewayId] } };

    return from(language).pipe(
      mergeMap((searchLanguage) =>
        this.coordinator.fetchGame({ correlationId, gatewayId, externalId, searchLanguage }),
      ),
      takeUntil(timer(deadline)),
      map((response: CoordinatorFetchGameResponse): GameFamilies | undefined =>
        this.familiesOfFetchedGame(response, gatewayId, externalId),
      ),
      catchError((err) => {
        logFailure(this.logger, `Game fetch for the families of a game at DataGateway ${gatewayId} failed`, err);
        return of(unavailable);
      }),
      // Ended with no answer: the deadline passed while the game was read.
      defaultIfEmpty(undefined),
      map((answer) => {
        if (answer !== undefined) {
          return answer;
        }

        this.logger.warn(
          `Game fetch for the families of a game at DataGateway ${gatewayId} didn't finish within ${
            DATA_GATEWAY_DEADLINE_MS / 1000
          } s`,
        );
        return unavailable;
      }),
    );
  }

  /** What FetchGame's answer says of the game's families (#1450). */
  private familiesOfFetchedGame(
    response: CoordinatorFetchGameResponse,
    gatewayId: string,
    externalId: string,
  ): GameFamilies {
    switch (response.status) {
      case ResultStatus.RESULT_STATUS_RESULT: {
        const seen = new Set<string>();
        const families: FamilyHeaderDto[] = [];

        for (const { externalId: familyExternalId, name, kind } of response.game?.families ?? []) {
          const storedKind = toStoredFamilyType(kind);
          if (storedKind === undefined || seen.has(familyExternalId)) {
            continue;
          }

          seen.add(familyExternalId);
          families.push({ externalId: familyExternalId, name, kind: storedKind });
        }

        return { excludedExternalId: response.game?.externalId || externalId, families };
      }

      case ResultStatus.RESULT_STATUS_NOT_FOUND:
        return { excludedExternalId: externalId, families: [] };

      case ResultStatus.RESULT_STATUS_RATE_LIMITED:
        return { status: { rateLimitedSources: [gatewayId] } };

      case ResultStatus.RESULT_STATUS_UNAVAILABLE:
        return { status: { unavailableSources: [gatewayId] } };

      default:
        return { status: { errors: { [gatewayId]: { message: response.message ?? 'Unknown error' } } } };
    }
  }

  /**
   * One family's page, in search's answer shape, with the family, its total
   * and whether it has more games after the page (#1450). The total is the
   * DataGateway's, unadjusted for a row left out. A call that fails answers
   * the family unavailable, its detail logged. So does one still running at
   * `deadline`, keeping the rows it sent, and one whose turn comes after it,
   * which isn't asked.
   */
  private familyAnswer(
    correlationId: string,
    { gatewayId, pageSize, offset }: FamiliesQueryDto,
    family: FamilyHeaderDto,
    excludedExternalId: string | undefined,
    language: Promise<string | undefined>,
    deadline: Date,
  ): Observable<FamilyAnswerDto> {
    const unavailable: SearchGameResult = { correlationId, gatewayId, status: ResultStatus.RESULT_STATUS_UNAVAILABLE };

    return defer(() => {
      if (Date.now() >= deadline.getTime()) {
        this.logger.warn(`Family games fetch for DataGateway ${gatewayId} wasn't started before the deadline`);
        return of([unavailable]);
      }

      let finished = false;

      return from(language).pipe(
        mergeMap((searchLanguage) =>
          this.coordinator.fetchFamilyGames({
            correlationId,
            gatewayId,
            familyExternalId: family.externalId,
            searchLanguage,
            limit: pageSize,
            offset,
          }),
        ),
        catchError((err) => {
          logFailure(this.logger, `Family games fetch failed for DataGateway ${gatewayId}`, err);
          return of(unavailable);
        }),
        tap({ complete: () => (finished = true) }),
        takeUntil(timer(deadline)),
        toArray(),
        map((frames) => {
          if (finished) {
            return frames;
          }

          this.logger.warn(
            `Family games fetch for DataGateway ${gatewayId} didn't finish within ${DATA_GATEWAY_DEADLINE_MS / 1000} s`,
          );
          return [...frames, unavailable];
        }),
      );
    }).pipe(
      map((frames): FamilyAnswerDto => {
        const done = frames.find((frame) => frame.status === ResultStatus.RESULT_STATUS_SOURCE_DONE);
        const total = done?.total;
        const rows = frames.filter(
          (frame) =>
            !(
              excludedExternalId !== undefined &&
              frame.status === ResultStatus.RESULT_STATUS_RESULT &&
              frame.game?.externalId === excludedExternalId
            ),
        );
        // The correlation ID is the envelope's, and a family has no search
        // filter to skip a DataGateway, so neither is carried on an entry.
        const { resultsBySource, errors, rateLimitedSources, unavailableSources } = this.buildResponse(
          correlationId,
          [],
          { correlationId, results: rows },
        );
        // A page that failed is asked for again, so it says nothing of what follows it.
        const listed = done !== undefined && !errors && !rateLimitedSources && !unavailableSources;

        return {
          family,
          resultsBySource,
          ...(errors && { errors }),
          ...(rateLimitedSources && { rateLimitedSources }),
          ...(unavailableSources && { unavailableSources }),
          ...(total !== undefined && { total }),
          ...(listed && { hasMore: this.familyHasMore(frames, offset + pageSize, total) }),
        };
      }),
    );
  }

  /**
   * Whether a family has games after the page that ends at `pageEnd` (#1450).
   * A DataGateway that doesn't count the family sends an empty page only past
   * its end, so any game it sent, the one left out of the rows included,
   * means there may be more.
   */
  private familyHasMore(frames: SearchGameResult[], pageEnd: number, total: number | undefined): boolean {
    return total !== undefined
      ? pageEnd < total
      : frames.some((frame) => frame.status === ResultStatus.RESULT_STATUS_RESULT);
  }

  private buildResponse(
    correlationId: string,
    localResults: WsGameSearchResult[],
    externalResponse: SearchGamesResponse | null,
  ): SearchResponseDto {
    const resultsBySource: Record<string, WsGameSearchResult[]> = {};
    const errors: Record<string, { message: string }> = {};
    const rateLimitedSources: string[] = [];
    const unavailableSources: string[] = [];
    const unfilterableSources: string[] = [];

    if (localResults.length > 0) {
      resultsBySource['local'] = localResults;
    }

    if (externalResponse) {
      for (const result of externalResponse.results) {
        const source = result.gatewayId;
        if (!source) {
          continue;
        }

        switch (result.status) {
          case ResultStatus.RESULT_STATUS_RESULT: {
            if (!result.game) {
              break;
            }

            if (!resultsBySource[source]) {
              resultsBySource[source] = [];
            }

            resultsBySource[source].push(this.mapProtoGame(result));
            break;
          }

          case ResultStatus.RESULT_STATUS_ERROR: {
            errors[source] = { message: result.message ?? 'Unknown error' };
            break;
          }

          case ResultStatus.RESULT_STATUS_RATE_LIMITED: {
            rateLimitedSources.push(source);
            break;
          }

          case ResultStatus.RESULT_STATUS_UNAVAILABLE: {
            unavailableSources.push(source);
            break;
          }

          // A DataGateway the search's filter skipped (#869). Without a note
          // of it, a player-count or play-time search would show each such
          // DataGateway as having found nothing.
          case ResultStatus.RESULT_STATUS_UNFILTERABLE: {
            unfilterableSources.push(source);
            break;
          }
        }
      }
    }

    return {
      correlationId,
      resultsBySource,
      ...(Object.keys(errors).length > 0 && { errors }),
      ...(rateLimitedSources.length > 0 && { rateLimitedSources }),
      ...(unavailableSources.length > 0 && { unavailableSources }),
      ...(unfilterableSources.length > 0 && { unfilterableSources }),
    };
  }

  /**
   * Maps a coordinator RESULT_STATUS_RESULT frame into a WsGameSearchResult.
   * Shared by the REST {@link buildResponse} and the WS GameSearchGateway so the
   * proto→DTO mapping lives in one place. The caller must have checked that
   * `result.game` is present (RESULT_STATUS_RESULT).
   */
  mapProtoGame(result: SearchGameResult): WsGameSearchResult {
    const game = result.game!;

    return {
      entity: 'game',
      externalId: game.externalId,
      title: game.title,
      contentType: game.contentType.toString(),
      gameType: toStoredGameType(game.gameType) ?? null,
      yearPublished: game.yearPublished,
      thumbnailUrl: game.thumbnailUrl,
      sourceUrl: game.sourceUrl,
      summary: game.summary,
      averageRating: game.averageRating,
      minPlayers: game.minPlayers,
      maxPlayers: game.maxPlayers,
      minPlayTime: game.minPlaytime,
      maxPlayTime: game.maxPlaytime,
      baseGameExternalIds: game.baseGameExternalIds ?? [],
      inSystem: result.inSystem ?? false,
      gameId: result.gameId,

      platforms: (game.availablePlatforms ?? []).map((p) => ({
        externalId: p.externalId,
        name: p.name,
        abbreviation: p.abbreviation,
        platformType: p.platformType.toString(),
      })),

      availableReleases: (game.availableReleases ?? []).map((r) => ({
        externalId: r.externalId,
        platform: {
          ...r.platform!,
        },
        status: r.status.toString(),
        releaseDate: r.releaseDate,
        languages: (r.languages ?? []).map((l) => ({
          tag: l.ietfTag,
          iso6393: l.iso6393,
          iso6391: l.iso6391,
          name: l.name,
        })),
      })),
    };
  }
}

/**
 * The frames with each row kept once per DataGateway and external ID, and
 * each status once per DataGateway, in the order they arrived (#1067).
 */
function oncePerDataGateway(results: SearchGameResult[]): SearchGameResult[] {
  const seen = new Set<string>();

  return results.filter((result) => {
    const key = JSON.stringify(
      result.status === ResultStatus.RESULT_STATUS_RESULT && result.game
        ? [result.gatewayId, 'row', result.game.externalId]
        : [result.gatewayId, 'status', result.status],
    );

    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}
