import type { PluginHeldSettings } from '@bge/database';
import type { PluginServerSettings, PluginUnitSettings } from '@boardgamesempire/plugin-manifest';
import { pluginSecretIssue } from '../secrets/plugin-secret.errors';
import type { PluginConfigIssue } from './config-schema.errors';

/**
 * The required plugin secrets of one settings part that a unit doesn't hold
 * (#581), one `secret-required` issue at `secrets.<name>` for each, in the
 * order the part declares them. The sibling of `configDocumentIssues`: a
 * unit's settings conform only when both are empty, so `judgeSettings`, the
 * switch-on gates and the loader judge secrets in one place.
 *
 * Only a required secret counts. A name the unit holds that the part doesn't
 * declare, or declares optional, neither cures nor fails anything: a secret
 * a new version stopped declaring is kept but withheld. A part the manifest
 * leaves out requires nothing.
 */
export function missingSecretIssues(
  slug: string,
  part: PluginServerSettings | PluginUnitSettings | undefined,
  held: Pick<PluginHeldSettings, 'secrets'>,
): readonly PluginConfigIssue[] {
  return (part?.secrets ?? [])
    .filter((secret) => secret.required && !held.secrets.has(secret.name))
    .map((secret) => pluginSecretIssue(slug, secret.name, 'secret-required'));
}
