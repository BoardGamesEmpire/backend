import { PLUGIN_SECRET_MAX_LENGTH } from '@boardgamesempire/plugin-manifest';
import type { PluginConfigIssue } from '../config/config-schema.errors';

/**
 * How a plugin secret is refused (#581). A refused secret is not an error
 * class of its own: a sent secret's issues join the settings document's in
 * one `PluginConfigValidationError`, so a form that sends settings and
 * secrets together gets one 422 with every issue, and a required secret that
 * isn't set joins the schema violations a switch-on gate lists. These
 * keywords tell a secret's issue apart from a schema keyword.
 */
export const PLUGIN_SECRET_ISSUE_KEYWORDS = [
  'secret-empty',
  'secret-not-string',
  'secret-required',
  'secret-required-clear',
  'secret-too-long',
  'secret-undeclared',
] as const;
export type PluginSecretIssueKeyword = (typeof PLUGIN_SECRET_ISSUE_KEYWORDS)[number];

/**
 * The longest name an issue repeats back (#581). A declared name is short,
 * but an undeclared one is whatever key the client sent, at any length, and
 * the issue reaches the response and the logs.
 */
export const PLUGIN_SECRET_ISSUE_NAME_MAX_LENGTH = 64;

/** A sent name as an issue repeats it: cut to {@link PLUGIN_SECRET_ISSUE_NAME_MAX_LENGTH} characters, marked with `…`. */
function shownName(name: string): string {
  return name.length > PLUGIN_SECRET_ISSUE_NAME_MAX_LENGTH
    ? `${name.slice(0, PLUGIN_SECRET_ISSUE_NAME_MAX_LENGTH)}…`
    : name;
}

/**
 * Where a secret's issue points: `secrets.<name>` (#581). A schema issue's
 * path is a JSON pointer into the settings document (`/webhookUrl`, `''`),
 * which always starts with `/` or is empty, so the two can never collide.
 * An overlong name is cut, as in the message.
 */
export function pluginSecretIssuePath(name: string): string {
  return `secrets.${shownName(name)}`;
}

/**
 * One refused secret, in the issue shape the settings document's schema
 * issues use. The message names the plugin and the secret, never the value:
 * the error that carries it reaches the API response and the logs (#581).
 */
export function pluginSecretIssue(slug: string, name: string, keyword: PluginSecretIssueKeyword): PluginConfigIssue {
  return { path: pluginSecretIssuePath(name), keyword, message: secretIssueMessage(slug, shownName(name), keyword) };
}

function secretIssueMessage(slug: string, name: string, keyword: PluginSecretIssueKeyword): string {
  switch (keyword) {
    case 'secret-empty':
      return `Secret '${name}' of plugin '${slug}' can't be empty; send null to clear it`;
    case 'secret-not-string':
      return `Secret '${name}' of plugin '${slug}' must be a string, or null to clear it`;
    case 'secret-required':
      return `Secret '${name}' of plugin '${slug}' is required and isn't set`;
    case 'secret-required-clear':
      return `Secret '${name}' of plugin '${slug}' is required and can't be cleared; send a new value to replace it`;
    case 'secret-too-long':
      return `Secret '${name}' of plugin '${slug}' must be at most ${PLUGIN_SECRET_MAX_LENGTH} characters`;
    case 'secret-undeclared':
      return `Plugin '${slug}' declares no secret '${name}' here`;
  }
}
