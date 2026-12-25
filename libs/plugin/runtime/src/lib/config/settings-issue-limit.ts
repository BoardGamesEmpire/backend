import type { PluginConfigIssue } from './config-schema.errors';
import { MORE_ISSUES_KEYWORD } from './config-schema.errors';

/**
 * The most issues one judgment of settings lists (#1173). A list setting
 * raises an issue for each bad item, and an undeclared secret one for each
 * name, so a request body within the size limit could otherwise get an answer
 * many times its own size.
 */
export const SETTINGS_ISSUES_MAX = 100;

/** Says the list stops short, so a reader who fixes all of it isn't surprised by the rest. */
const MORE_ISSUES: PluginConfigIssue = {
  path: '',
  keyword: MORE_ISSUES_KEYWORD,
  message: `only the first ${SETTINGS_ISSUES_MAX} problems are listed`,
  params: { limit: SETTINGS_ISSUES_MAX },
};

/** The issue of each thing `found`, for the first {@link SETTINGS_ISSUES_MAX} of them. */
export function limitedIssues<T>(
  found: readonly T[],
  issueOf: (item: T) => PluginConfigIssue,
): readonly PluginConfigIssue[] {
  // Cut before it is mapped: the issues are the large part, not what they are made from.
  const issues = found.slice(0, SETTINGS_ISSUES_MAX).map((item) => issueOf(item));

  return found.length > SETTINGS_ISSUES_MAX ? [...issues, MORE_ISSUES] : issues;
}
