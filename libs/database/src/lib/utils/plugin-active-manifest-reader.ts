import type { PluginGrantScope } from '../client';

/**
 * Injection token for the {@link PluginActiveManifestReader}. The plugin
 * runtime provides it; the permissions lib's snapshot read and the permission
 * catalog inject it for the manifest bound (#577), and the dormancy rule takes
 * what it answers (#1151). Shared from here for the reason
 * `SERVER_SCOPE_SENTINEL` is: the reader side cannot import the runtime, and
 * the runtime stays off the permissions lib (#409).
 */
export const PLUGIN_ACTIVE_MANIFEST_READER = Symbol('PLUGIN_ACTIVE_MANIFEST_READER');

/** One permission the active manifest requests, at the decision scope its consent scope maps to. */
export interface PluginRequestedPermission {
  readonly scopeType: PluginGrantScope;

  /** The canonical slug, as grant rows carry it. */
  readonly slug: string;
}

/**
 * The parts of a manifest's `config`, one for each kind of consent unit
 * (#581). The same union as `PluginSettingsPart` in
 * `@boardgamesempire/plugin-manifest`, restated because this lib does not
 * depend on the manifest lib; the runtime builds {@link PluginActiveManifest}
 * from the manifest's own parts, so the two meet there.
 */
export type PluginSettingsPart = 'household' | 'server' | 'user';

/**
 * The settings one part of a plugin holds for one consent unit, as the
 * dormancy rule reads them (#697, #581): the document exactly as stored, and
 * the names of the plugin secrets set for the unit. Only a required secret
 * counts toward conformance, so a caller whose part declares none passes an
 * empty set without reading the secret store
 * ({@link PluginActiveManifest.requiresSecrets}).
 */
export interface PluginHeldSettings {
  readonly document: unknown;
  readonly secrets: ReadonlySet<string>;
}

/**
 * How the active manifest's settings part judges one unit's settings (#1151,
 * #581): they conform, the part's schema rejects them, or that schema itself
 * cannot be used, in which case nothing is learned about the document.
 */
export type PluginConfigVerdict = 'conforms' | 'rejected' | 'schema-unusable';

/**
 * What the dormancy rule and the manifest bound need from one re-validated
 * active manifest (#577, #1151). The runtime builds it, because only the
 * runtime can re-validate a manifest and compile its schemas; it is described
 * here because the readers that consume it cannot import the runtime.
 */
export interface PluginActiveManifest {
  /** False when the manifest's scope is `server`: no household can hold a unit enablement under it. */
  readonly householdSurface: boolean;

  /**
   * Judges one unit's settings against the named part (#581): the document
   * against the part's schema, and the secrets against the part's required
   * secrets, each of which must be among the names held. A name the part
   * doesn't declare counts for nothing. A part the manifest leaves out judges
   * every unit's settings `'conforms'`: nothing can be written there, so
   * there is nothing for the unit to fail.
   *
   * A schema that cannot be used is `'schema-unusable'` whatever the document
   * is; otherwise a document that is not a plain object is `'rejected'`, and
   * so is one the schema's validator cannot get through (a document nested
   * deeper than a recursive schema can follow), and so are settings missing a
   * required secret or holding a value that names no host where the plugin
   * takes one from it (#1293). Neither the document nor an unusable schema makes it
   * throw, since both are answers, and every read of the unit asks.
   */
  judgeSettings(part: PluginSettingsPart, held: PluginHeldSettings): PluginConfigVerdict;

  /** Which settings parts the manifest declares (#581). */
  readonly parts: Readonly<Record<PluginSettingsPart, boolean>>;

  readonly requested: readonly PluginRequestedPermission[];

  /**
   * Which settings parts declare a required plugin secret (#581). A reader
   * reads set secret names only for these parts, so judging a plugin that
   * requires none costs no secret query.
   */
  readonly requiresSecrets: Readonly<Record<PluginSettingsPart, boolean>>;
}

/** What the reader answers for one plugin row: the active manifest, or why its stored JSON cannot be read. */
export type PluginActiveManifestReading =
  | { readonly manifest: PluginActiveManifest; readonly valid: true }
  | { readonly detail: string; readonly valid: false };

/**
 * Reads a plugin's ACTIVE manifest, re-validating the stored JSON rather than
 * trusting it (#577). A consent decision confers only while the active
 * manifest requests that permission at that scope, and a unit's dormancy is
 * worked out from the same manifest (#1151).
 */
export interface PluginActiveManifestReader {
  read(row: {
    readonly manifestJson: unknown;
    readonly slug: string;
    readonly version: string;
  }): PluginActiveManifestReading;
}

/**
 * The manifest bound (#577): whether the active manifest, as `requested`
 * lists it, requests a decision's permission at that decision's scope. Shared
 * by the plugin ability read, the permission catalog's count of the consent
 * decisions an edit affects (#772) and the update comparator's risk check
 * (#1152), so none of them can disagree.
 */
export function requestedByManifest(
  requested: readonly PluginRequestedPermission[],
): (decision: { readonly permissionSlug: string; readonly scopeType: PluginGrantScope }) => boolean {
  const keys = new Set(requested.map(({ slug, scopeType }) => `${scopeType}|${slug}`));

  return ({ scopeType, permissionSlug }) => keys.has(`${scopeType}|${permissionSlug}`);
}
