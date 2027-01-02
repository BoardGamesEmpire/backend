/**
 * The most entries a home layout may hold (#1830). The app's own home
 * sections are a handful, and each plugin adds a few, so a hundred is room to
 * spare. The client's Customize screen keeps focus state for every entry, so an
 * unbounded list could stall it.
 */
export const HOME_LAYOUT_MAX_ENTRIES = 100;

/**
 * The longest a home section's id may be, in characters (#1830). A plugin's
 * home section id holds the plugin's slug, which takes up to 104 of them
 * (#1102), so a key always has at least 56.
 */
export const HOME_SECTION_ID_MAX_LENGTH = 168;

/**
 * The most a home section's settings may take, in UTF-8 bytes of their JSON
 * (#1830). None of the app's own home sections has settings yet. Bytes, not
 * characters, so text in any script is held to the same size it is stored at.
 */
export const HOME_SECTION_SETTINGS_MAX_BYTES = 1024;

/**
 * The stable codes a home layout's errors carry, so a client can tell them
 * apart (#1830). An object of string literals rather than an enum, as
 * `PrivacyPolicyErrorCode` is: `CodedHttpException` takes an upper-case
 * string, and an enum member is not one to the compiler.
 */
export const HomeLayoutErrorCode = {
  Empty: 'HOME_LAYOUT_EMPTY',
  TooManyEntries: 'HOME_LAYOUT_TOO_MANY_ENTRIES',
  InvalidEntry: 'HOME_LAYOUT_INVALID_ENTRY',
  InvalidId: 'HOME_LAYOUT_INVALID_ID',
  IdTooLong: 'HOME_LAYOUT_ID_TOO_LONG',
  DuplicateId: 'HOME_LAYOUT_DUPLICATE_ID',
  SettingsTooLarge: 'HOME_LAYOUT_SETTINGS_TOO_LARGE',
  Changed: 'HOME_LAYOUT_CHANGED',
} as const;

export type HomeLayoutErrorCode = (typeof HomeLayoutErrorCode)[keyof typeof HomeLayoutErrorCode];
