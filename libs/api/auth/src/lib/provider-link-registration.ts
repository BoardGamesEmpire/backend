import type { I18nPath } from '@bge/i18n';

/**
 * The stable code a link refused to an anonymous user carries, so a client
 * can announce or rephrase it (#1049).
 */
export const PROVIDER_LINK_NEEDS_REGISTRATION = 'PROVIDER_LINK_NEEDS_REGISTRATION';

/** The refusal's message, by its key in the message catalog. */
export const NEEDS_REGISTRATION_MESSAGE: I18nPath = 'errors.auth.provider_link_needs_registration';

/**
 * Whether `user` is an anonymous user, by the anonymous plugin's
 * `isAnonymous` field. Only a registered user may link a sign-in provider
 * (#1049): a link to an anonymous user would leave a provider signing in to a
 * temporary identity that keeps the anonymous role, since linking never
 * registers the user.
 */
export function isAnonymousUser(user: object): boolean {
  return 'isAnonymous' in user && user.isAnonymous === true;
}
