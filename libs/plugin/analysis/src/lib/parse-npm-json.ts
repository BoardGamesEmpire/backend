/**
 * The value of a `package.json` or `package-lock.json` from its text, read as
 * npm reads it: past one leading byte order mark, which JSON.parse refuses.
 * Every check on those two files parses them here, or a mark npm ignores would
 * hide the file from the check, and so does the server's plugin loader, or a
 * plugin the checks accept would fail to load (#1855). Throws a SyntaxError on
 * text that is not JSON.
 */
export const parseNpmJson = (text: string): unknown => JSON.parse(text.replace(/^\uFEFF/, ''));
