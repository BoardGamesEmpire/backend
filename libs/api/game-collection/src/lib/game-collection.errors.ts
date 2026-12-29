import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';

/**
 * The refusal for a collection entry the actor can't see: missing, already
 * removed, or outside their scope, which the 404 never tells apart. Its code
 * says the 404 is about this row, so a client may read it as "already removed"
 * and complete a queued removal, where a 404 without it (a route that moved,
 * an id that matched no route) may not (#634).
 */
export function collectionEntryNotFound(id: string): CodedHttpException {
  return new CodedHttpException(
    Http.NotFound,
    'COLLECTION_ENTRY_NOT_FOUND',
    t('errors.game_collection.not_found', { id }),
  );
}

/**
 * The refusal for a copy the route's entry doesn't hold: missing, on another
 * entry, or on an entry the actor can't write, which the 404 never tells
 * apart. Like `collectionEntryNotFound`, its code says the 404 is about this
 * row (#1231). A taken-back copy never existed, so it answers this on every
 * write but its take-back and the undo of it.
 */
export function copyNotFound(id: string): CodedHttpException {
  return new CodedHttpException(
    Http.NotFound,
    'COLLECTION_COPY_NOT_FOUND',
    t('errors.game_collection.copy_not_found', { id }),
  );
}

/**
 * The refusal for a revision the route's copy doesn't hold: missing, a
 * revision of another copy, or one whose stored values can't be read back,
 * which the 404 never tells apart. Like `copyNotFound`, its code says the 404
 * is about this row (#1231).
 */
export function revisionNotFound(id: string): CodedHttpException {
  return new CodedHttpException(
    Http.NotFound,
    'COLLECTION_REVISION_NOT_FOUND',
    t('errors.game_collection.revision_not_found', { id }),
  );
}

/**
 * The refusal for a rating change the route's entry doesn't hold: missing, on
 * another entry, on another user's entry, or taken back (where the route
 * takes only its take-back and the undo of it), which the 404 never tells
 * apart. Like `copyNotFound`, its code says the 404 is about this row (#1231).
 */
export function ratingChangeNotFound(id: string): CodedHttpException {
  return new CodedHttpException(
    Http.NotFound,
    'COLLECTION_RATING_CHANGE_NOT_FOUND',
    t('errors.game_collection.rating_change_not_found', { id }),
  );
}

/**
 * An entry holds at most `max` copies, removed and taken-back ones included;
 * `limit` carries the number for a client, as a quota's does (#1231).
 */
export function copyLimitReached(max: number): CodedHttpException {
  return new CodedHttpException(
    Http.Conflict,
    'COLLECTION_COPY_LIMIT_REACHED',
    t('errors.game_collection.copy_limit_reached', { max }),
    { fields: { limit: max } },
  );
}

/** A removal's date and reason describe a removal, so a copy not removed has none to edit (#1231). */
export function copyNotRemoved(): CodedHttpException {
  return new CodedHttpException(
    Http.Conflict,
    'COLLECTION_COPY_NOT_REMOVED',
    t('errors.game_collection.copy_not_removed'),
  );
}

/**
 * Taking back the entry's last owned copy would leave a game the user has
 * with no copy, so it is refused: add the right copy first, or remove the
 * game (#1231).
 */
export function lastCopyTakeBack(): CodedHttpException {
  return new CodedHttpException(Http.Conflict, 'COLLECTION_LAST_COPY', t('errors.game_collection.last_copy'));
}

/** A condition describes a physical object, so a digital copy has none (#1231). */
export function conditionOnDigital(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'COLLECTION_CONDITION_DIGITAL',
    t('errors.game_collection.condition_digital'),
  );
}

/** A store is where a digital copy was bought, so a physical copy has none (#933). */
export function storeOnPhysical(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'COLLECTION_STORE_PHYSICAL',
    t('errors.game_collection.store_physical'),
  );
}

/**
 * The store a copy names doesn't exist (#933), under the code and message the
 * store routes give the same id. Defined here rather than imported, so this
 * lib takes no import from the store lib.
 */
export function storeNotFound(id: string): CodedHttpException {
  return new CodedHttpException(Http.NotFound, 'STORE_NOT_FOUND', t('errors.store.not_found', { id }));
}

/**
 * The store a copy newly names has been retired (#933). A copy that already
 * names it keeps it, so only a new choice is refused. The message names the
 * store by its name, which a person recognises where its id means nothing.
 */
export function storeRetired(name: string): CodedHttpException {
  return new CodedHttpException(Http.Conflict, 'STORE_RETIRED', t('errors.store.retired', { name }));
}

/** The dates a request may set on a copy or a rating change, by their wire names (#1231). */
export type CollectionDateField = 'acquiredOn' | 'occurredOn' | 'removedOn';

/** What each date's refusal says, so a PATCH sending both names the one refused (#1231). */
const DATE_IN_FUTURE_MESSAGES = {
  acquiredOn: 'errors.game_collection.acquired_on_in_future',
  occurredOn: 'errors.game_collection.occurred_on_in_future',
  removedOn: 'errors.game_collection.removed_on_in_future',
} as const satisfies Record<CollectionDateField, string>;

/**
 * A copy's acquisition or removal, or a rating change, is dated on a day that
 * has not come yet anywhere on Earth (#1231). `field` names which date, in the
 * message and in the envelope's `field`, so a client can mark the right input.
 */
export function dateInFuture(field: CollectionDateField): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'COLLECTION_DATE_IN_FUTURE', t(DATE_IN_FUTURE_MESSAGES[field]), {
    fields: { field },
  });
}

/** A copy can't be removed before it was acquired (#1231). */
export function dateOrder(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'COLLECTION_DATE_ORDER', t('errors.game_collection.date_order'));
}

/** The price names a currency that ISO 4217 doesn't list; `code` is what the client sent (#1231). */
export function currencyUnknown(code: string): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'COLLECTION_CURRENCY_UNKNOWN',
    t('errors.game_collection.currency_unknown', { code }),
  );
}

/**
 * The platform game an add names is missing, read so or gone before the
 * entry's insert, under the code the list routes give the same row (#1231).
 */
export function platformGameNotFound(id: string): CodedHttpException {
  return new CodedHttpException(Http.NotFound, 'PLATFORM_GAME_NOT_FOUND', t('errors.platform_game.not_found', { id }));
}

/**
 * The release a copy names as its edition is missing, read so or gone before
 * the copy's write, under the code the list routes give the same row (#1231).
 */
export function releaseNotFound(id: string): CodedHttpException {
  return new CodedHttpException(Http.NotFound, 'GAME_RELEASE_NOT_FOUND', t('errors.game_release.not_found', { id }));
}

/** The release a copy names is a release of another platform game than its entry's (#1231). */
export function releasePlatformMismatch(releaseId: string, platformGameId: string): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'COLLECTION_RELEASE_PLATFORM_MISMATCH',
    t('errors.game_collection.release_platform_mismatch', { releaseId, platformGameId }),
  );
}

/** An add that names no platform game and no product, or both (#1573). */
export function entryOneTarget(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'COLLECTION_ENTRY_ONE_TARGET', t('errors.game_collection.one_target'));
}

/**
 * The product an add names is one version of a product, which an entry never
 * names: its copies do (#1573). Only for a version the actor can read, since
 * it says the version is there.
 */
export function entryNamesVersion(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'COLLECTION_ENTRY_NAMES_VERSION',
    t('errors.game_collection.names_version'),
  );
}

/** Only a game is played, so an entry for a product can't be marked to play again (#1573). */
export function playAgainOnProduct(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'COLLECTION_PLAY_AGAIN_ON_PRODUCT',
    t('errors.game_collection.play_again_on_product'),
  );
}

/** A copy of a product names an edition, which only a copy of a game has (#1573). */
export function releaseNeedsGame(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'COLLECTION_RELEASE_NEEDS_GAME',
    t('errors.game_collection.release_needs_game'),
  );
}

/** A copy of a game names a product version, which only a copy of a product has (#1573). */
export function versionNeedsProduct(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'COLLECTION_VERSION_NEEDS_PRODUCT',
    t('errors.game_collection.version_needs_product'),
  );
}

/**
 * The version a copy names isn't one of its entry's product, or is deleted,
 * or is newly chosen and the actor can't read it (#1573). One answer for them
 * all, so an id never says that someone else's version is there.
 */
export function productVersionNotFound(id: string): CodedHttpException {
  return new CodedHttpException(
    Http.NotFound,
    'PRODUCT_VERSION_NOT_FOUND',
    t('errors.product.version_not_found', { id }),
  );
}
