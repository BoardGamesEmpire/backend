import type { DiagnosticParams, PluginSettingsPart } from '@boardgamesempire/plugin-manifest';

/**
 * Typed failures for settings-payload validation against the schema of a
 * manifest's settings part (#320, #581). Domain errors, not HTTP exceptions —
 * the API filter owns the status mapping, same discipline as the install,
 * update, and consent act errors.
 *
 * The two classes deliberately split by who can act (the same contract as
 * `PluginUpdateManifestError.source`): a payload that violates the schema is
 * the caller's to fix, while a schema that cannot compile is stored-state
 * corruption the caller cannot touch.
 */

/**
 * One issue with submitted settings. For a schema violation, `path` is a JSON
 * pointer into the document, '' for the root. It points at the setting the
 * issue is about, one that is missing or that the schema doesn't know
 * included, so a form can show the message beside that field and tell a screen
 * reader which field it belongs to (#1173). For a plugin secret, it is
 * `secrets.<name>` and the keyword starts with `secret-` (#581): no JSON
 * pointer can equal it, since a pointer starts with `/` or is empty.
 */
export interface PluginConfigIssue {
  readonly keyword: string;

  /** English, for logs. The API answers in the reader's language instead (#1173). */
  readonly message: string;

  /** The values the message is built from (#1173). */
  readonly params: DiagnosticParams;

  readonly path: string;
}

/** The issue that says the list of issues stops short (#1173). */
export const MORE_ISSUES_KEYWORD = 'more-issues';

/** The issue of a setting a plugin takes a host from, when its value names none the server can connect to (#1293). */
export const OUTBOUND_HOST_KEYWORD = 'outbound-host';

/** The issue of settings the schema's validator could not judge (#1151). */
export const UNCHECKABLE_KEYWORD = 'uncheckable';

/** The submitted settings violate the schema of their part of the manifest's `config` — a caller error, collect-all. */
export class PluginConfigValidationError extends Error {
  override readonly name = 'PluginConfigValidationError';

  constructor(
    public readonly slug: string,
    public readonly issues: readonly PluginConfigIssue[],
  ) {
    super(
      `Plugin '${slug}' config rejected: ${issues.length} schema violation(s) — ` +
        issues.map((issue) => `${issue.path === '' ? '<root>' : issue.path}: ${issue.message}`).join('; '),
    );
  }
}

/**
 * A settings part's schema itself cannot be compiled into a validator. The
 * schema passed manifest validation (which checks "is an object", never
 * interprets it), so this surfaces on first use — corrupted or author-broken
 * server state, never a payload problem.
 */
export class PluginConfigSchemaUnusableError extends Error {
  override readonly name = 'PluginConfigSchemaUnusableError';

  constructor(
    public readonly slug: string,
    public readonly version: string,
    /** The compiler's reason alone, for a caller that names the plugin itself (the loader's log, #697). */
    public readonly detail: string,
  ) {
    super(
      `Plugin '${slug}'@${version} declares a settings schema that cannot be compiled: ${detail} — ` +
        'settings writes are impossible until the plugin ships a usable schema',
    );
  }
}

/**
 * Settings were written or read for a kind of consent unit the active
 * manifest declares no settings part for (#581): a server settings write or
 * read for a plugin with no `config.server`, or a household's for one with no
 * `config.household`. A plugin with no household switch-on at all is refused
 * earlier, by `PluginUnitScopeError`. Nothing a caller sends can make a write
 * valid, and a read has nothing to show, so both are refused before any lock.
 */
export class PluginSettingsUndeclaredError extends Error {
  override readonly name = 'PluginSettingsUndeclaredError';

  constructor(
    public readonly slug: string,
    public readonly part: PluginSettingsPart,
  ) {
    super(`Plugin '${slug}' has no ${part} settings`);
  }
}
