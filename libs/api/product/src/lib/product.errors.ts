import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';

/** The refusal for a product that doesn't exist, or is deleted (#1571). */
export function productNotFound(id: string): CodedHttpException {
  return new CodedHttpException(Http.NotFound, 'PRODUCT_NOT_FOUND', t('errors.product.not_found', { id }));
}

/** A new or changed description longer than the server takes (#1577). */
export function productDescriptionTooLong(max: number): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'PRODUCT_DESCRIPTION_TOO_LONG',
    t('errors.product.description_too_long', { max }),
  );
}

/**
 * A Plays link needs a platform: owning the product is what lets someone play
 * the game, and that happens on one (#1571). Refused both for the link and for
 * clearing the platform while a Plays link stands.
 */
export function productPlatformRequired(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'PRODUCT_PLATFORM_REQUIRED', t('errors.product.platform_required'));
}

/** A version of a version: versions are one deep (#1571). */
export function productVersionNotNestable(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'PRODUCT_VERSION_NOT_NESTABLE',
    t('errors.product.version_not_nestable'),
  );
}

/** Narrowing the reach of a product the server owns, such as an imported one (#1576). */
export function productServerOwnedStaysPublic(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'PRODUCT_SERVER_OWNED_STAYS_PUBLIC',
    t('errors.product.server_owned_stays_public'),
  );
}

/** A version has no links of its own: it is read through its parent's (#1571). */
export function productVersionHasNoLinks(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'PRODUCT_VERSION_HAS_NO_LINKS',
    t('errors.product.version_has_no_links'),
  );
}

/** A change to what a version copies from its parent (#1571). */
export function productVersionFollowsParent(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'PRODUCT_VERSION_FOLLOWS_PARENT',
    t('errors.product.version_follows_parent'),
  );
}

/** A link to a game that doesn't exist, or is deleted (#1571). */
export function productGameNotFound(id: string): CodedHttpException {
  return new CodedHttpException(Http.NotFound, 'PRODUCT_GAME_NOT_FOUND', t('errors.product.game_not_found', { id }));
}

/** A platform that doesn't exist (#1571). */
export function productPlatformNotFound(id: string): CodedHttpException {
  return new CodedHttpException(
    Http.NotFound,
    'PRODUCT_PLATFORM_NOT_FOUND',
    t('errors.product.platform_not_found', { id }),
  );
}

/** A version in a language tag that doesn't exist (#1571). */
export function productLanguageNotFound(id: string): CodedHttpException {
  return new CodedHttpException(
    Http.NotFound,
    'PRODUCT_LANGUAGE_NOT_FOUND',
    t('errors.product.language_not_found', { id }),
  );
}

/** Two links to one game, whose roles would have to be guessed between (#1571). */
export function productGameLinkedTwice(id: string): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'PRODUCT_GAME_LINKED_TWICE',
    t('errors.product.game_linked_twice', { id }),
  );
}
