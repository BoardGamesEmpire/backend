import type { PluginServerSettings, PluginUnitSettings, ResolveLocaleOptions } from '@boardgamesempire/plugin-manifest';
import { isPlainJsonObject, resolveLocalizedString } from '@boardgamesempire/plugin-manifest';
import type { PluginSecretStatus } from '../secrets/plugin-secret.service';

/**
 * One declared plugin secret as a settings read shows it (#581): what a
 * form labels its field with, in the reader's language, and whether it is
 * set and since when. A secret's value is never part of it.
 */
export interface PluginSecretField extends PluginSecretStatus {
  /** The declaration's description, localized; null when it declares none. */
  readonly description: string | null;

  /** The declaration's label, localized. */
  readonly label: string;

  /** A unit whose required secret is not set needs configuration. */
  readonly required: boolean;
}

/**
 * One consent unit's settings as a read answers them (#581): what a settings
 * form needs to draw itself and fill itself in. A household admin never
 * receives the plugin manifest, so the read carries the part's schema and
 * secret declarations beside the stored document and each secret's status.
 */
export interface PluginSettingsRead {
  readonly config: Record<string, unknown>;

  /**
   * The server's settings only: the hosts the plugin may reach with these
   * settings, each with its port when only that port is allowed (#1293). The
   * outbound HTTP policy can still refuse one.
   */
  readonly outboundHosts?: readonly string[];

  /**
   * A household's or a user's part only: whether a first switch-on must
   * bring a settings document. Absent for the server's settings, which a
   * server admin writes apart from any switch.
   */
  readonly required?: boolean;

  /** The part's JSON Schema, as the plugin manifest declares it. */
  readonly schema: Record<string, unknown>;

  /** Each plugin secret the part declares, in its order. */
  readonly secrets: readonly PluginSecretField[];
}

/**
 * A stored settings document as a read shows it. Every writer stores an
 * object, so anything else (a JSON `null` or an array put there by hand) is
 * read as an empty document rather than served as a shape the API's response
 * does not describe.
 */
export function settingsDocumentOf(stored: unknown): Record<string, unknown> {
  return isPlainJsonObject(stored) ? stored : {};
}

/**
 * A settings read of one part (#581): its schema, its `required` where the
 * part has one, the stored document, and each declared secret with its
 * localized label and its status. `status` lists the part's declarations, as
 * `PluginSecretService.status` answers them.
 */
export function settingsReadOf(
  part: PluginServerSettings | PluginUnitSettings,
  stored: unknown,
  status: readonly PluginSecretStatus[],
  locale: ResolveLocaleOptions,
): PluginSettingsRead {
  const statusByName = new Map(status.map((secret) => [secret.name, secret]));
  const secrets = part.secrets.map((declared): PluginSecretField => {
    const { set = false, updatedAt = null } = statusByName.get(declared.name) ?? {};

    return {
      name: declared.name,
      label: resolveLocalizedString(declared.label, locale),
      description: declared.description === undefined ? null : resolveLocalizedString(declared.description, locale),
      required: declared.required,
      set,
      updatedAt,
    };
  });

  return {
    config: settingsDocumentOf(stored),
    ...('required' in part ? { required: part.required } : {}),
    schema: part.schema,
    secrets,
  };
}
