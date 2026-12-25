import { i18nValidationMessage } from '@bge/i18n-core';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Exclude, Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsPositive,
  Max,
  Min,
  Validate,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';

/**
 * Page size used when a caller omits `limit` and the endpoint's DTO does not
 * name a default of its own (see `CappedPaginationQueryDto`). It lives here,
 * once, because
 * page-based paging makes it part of the *contract* rather than an internal
 * fallback: `skip` is derived from `(page - 1) × limit`, so a service-local
 * default (the old `take: limit || 10`) would silently redefine what "page 2"
 * means, and the echoed `pagination.limit` would disagree with the rows sent.
 * See D-230-3 on #230.
 */
export const DEFAULT_PAGE_SIZE = 25;

/**
 * Default `limit` ceiling applied by the factory when a feature DTO does not
 * ask for a specific cap (see `CappedPaginationQueryDto` / `DefaultPaginationQueryDto`).
 *
 * It lives on the FACTORY, not this base class, on purpose. class-validator
 * unions inherited same-property metadata (stricter wins), so a `@Max` here
 * would become a hard floor every capped subclass is silently clamped to — an
 * endpoint could never opt into a larger page than the default. Keeping the
 * cap off the base leaves the factory the sole `limit`-cap declarer per chain,
 * so each endpoint's chosen `maxLimit` (e.g. audit logs at 200) actually holds.
 */
export const DEFAULT_MAX_PAGE_SIZE = 100;

/**
 * Ceiling on the derived `skip`. A bounded `take` still lets deep paging force
 * Prisma to `skip` (scan-and-discard) millions of rows per request — the same
 * self-DoS in a second dimension. This bounds the worst-case scan.
 *
 * NOTE: this is a hardening ceiling, not a real deep-pagination story. Clients
 * that must page past it should move to cursor/keyset pagination; offset paging
 * is O(skip) at the database regardless of this cap.
 */
export const DEFAULT_MAX_OFFSET = 100_000;

/**
 * The most games of one family a page holds (#1450). The API's route caps
 * `limit` at it, and the coordinator refuses a larger page, since a plugin
 * DataGateway is sent whatever paging it gets.
 */
export const FAMILY_GAMES_MAX_LIMIT = 50;

/**
 * The most DataGateways one game search may name (#1946). Each named one is
 * searched, so the API's route refuses a longer list, and the coordinator
 * refuses one too, whatever the API sent. No server has more than a handful.
 */
export const GAME_SEARCH_MAX_GATEWAY_IDS = 32;

/** Where an offset-native read starts when the caller names no offset. */
const DEFAULT_OFFSET = 0;

/**
 * Enforces the ceiling against the DERIVED skip rather than against `page`
 * directly (D-230-4 on #230). A fixed `@Max` on `page` would swing the
 * reachable row count by the size of `limit` — 100× between `limit=1` and
 * `limit=100` — and would bite legitimate callers first: games are a public
 * resource, so a large public instance is thousands of rows that a client pages
 * through at the default size. The row count is the thing worth bounding; the
 * page number is not.
 *
 * Because the check reads `limit` as well as `page`, it stays silent whenever
 * either input is not an integer: `?limit=abc` transforms to NaN, and reporting
 * a depth failure on `page` there would answer a question the caller did not
 * ask — the real error is `limit`, and its own validators already say so.
 *
 * The ceiling arrives as the decorator's first constraint rather than being
 * read from the constant here, so the message reports the value the check
 * used (`{constraints.0}` in the catalog). The message itself is named on the
 * decorator, as its siblings' are, where the #145 guardrail can see it.
 */
@ValidatorConstraint({ name: 'skipWithinCeiling' })
class SkipWithinCeiling implements ValidatorConstraintInterface {
  validate(_page: unknown, args: ValidationArguments): boolean {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- class-validator types the object under validation as `object`; this constraint is registered only on PaginationQueryDto (#1321)
    const { page, limit, skip } = args.object as PaginationQueryDto;
    const [maxOffset]: number[] = args.constraints;

    if (!Number.isInteger(page) || (limit !== undefined && !Number.isInteger(limit))) {
      return true;
    }

    return skip <= maxOffset;
  }
}

/**
 * Shape-only base for page-based query DTOs. `abstract` on purpose: it carries
 * no `limit` cap, so binding it directly would be unbounded (the #11 self-DoS).
 * Endpoints must go through the factory instead — `DefaultPaginationQueryDto`
 * for the common case, or `CappedPaginationQueryDto(n)` for a specific ceiling.
 *
 * The wire contract is `page` (1-based) + `limit`; `offset` is NOT accepted, and
 * the global pipe runs `forbidNonWhitelisted`, so a stale `?offset=` is a loud
 * 400 rather than a silently ignored parameter (D-230-1 on #230). Transports
 * that must stay offset-native — the gateway search fan-out, whose proto
 * contract and upstream vendor APIs are offset/skip-based — extend
 * {@link OffsetPaginationQueryDto} instead (D-230-5).
 */
export abstract class PaginationQueryDto {
  // `@IsInt` alongside `@IsPositive`: a fractional `limit` would flow into both
  // `take` and the derived `skip`, and Prisma rejects a non-integer `take` with
  // a 500 rather than the 400 the caller earned.
  @Type(() => Number)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @IsPositive({ message: i18nValidationMessage('validation.isPositive') })
  @IsOptional()
  limit?: number;

  @ApiPropertyOptional({ description: 'Page number, 1-based', minimum: 1, default: 1 })
  @Type(() => Number)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Validate(SkipWithinCeiling, [DEFAULT_MAX_OFFSET], {
    message: i18nValidationMessage('validation.skipWithinCeiling'),
  })
  @IsOptional()
  page = 1;

  /**
   * The resolved page size: what the endpoint will actually `take`, and the
   * value the response envelope echoes as `pagination.limit`. Reading it here
   * rather than re-defaulting per service is what keeps the echoed limit and
   * the derived {@link skip} in agreement.
   */
  @Exclude()
  get pageSize(): number {
    return this.limit ?? DEFAULT_PAGE_SIZE;
  }

  /**
   * Prisma `skip` for the requested page. Offset survives as this derived
   * database argument and nothing else — it is no longer a client input.
   */
  @Exclude()
  get skip(): number {
    return (this.page - 1) * this.pageSize;
  }
}

/**
 * Shape-only base for the offset-native transports: the REST/WS game search
 * fan-out passes its paging straight through to gateways whose proto contract
 * carries `optional int32 offset`, and on to vendor APIs that are offset/skip
 * based (IGDB `.offset()`, BGG `skip(offset)`). Converting to `page` at that
 * boundary would only mean converting back, so those DTOs keep `offset` —
 * D-230-5 on #230.
 *
 * Same `abstract`-and-uncapped contract as {@link PaginationQueryDto}: go
 * through `CappedOffsetPaginationQueryDto(n)`, never bind this directly.
 */
export abstract class OffsetPaginationQueryDto {
  @Type(() => Number)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @IsPositive({ message: i18nValidationMessage('validation.isPositive') })
  @IsOptional()
  limit?: number;

  /**
   * Bounded like {@link DEFAULT_MAX_OFFSET} describes. Unlike `limit`, `offset`
   * is declared here and re-declared nowhere, so it stays the single declarer
   * per chain and inherits cleanly (no class-validator union hazard).
   *
   * A null is the first page, as a null `limit` is the default page size
   * (#564). A WebSocket frame is JSON and can send one, `@IsOptional` lets it
   * through, and class-transformer would write it over the default, so the
   * local query would ask Prisma for `skip: null` and fail. Resolved here
   * rather than by each reader, so the local query and the gateway fan-out
   * read the same offset.
   */
  @Type(() => Number)
  @Transform(({ value }) => value ?? DEFAULT_OFFSET)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(0, { message: i18nValidationMessage('validation.min') })
  @Max(DEFAULT_MAX_OFFSET, { message: i18nValidationMessage('validation.max') })
  @IsOptional()
  offset = DEFAULT_OFFSET;

  /**
   * The resolved page size for a query this process runs itself, as on
   * {@link PaginationQueryDto}. The fan-out to gateways forwards the raw
   * `limit` instead, so each vendor still applies its own default (#378).
   */
  @Exclude()
  get pageSize(): number {
    return this.limit ?? DEFAULT_PAGE_SIZE;
  }
}
