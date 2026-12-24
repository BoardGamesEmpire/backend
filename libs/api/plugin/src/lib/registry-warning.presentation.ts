import type { I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import type { RegistryOutOfUse } from '@bge/plugin-artifacts';
import type { RegistryWarningDto } from './dto';

/** One code and one message per state, spelled out so a renamed key fails the type check (#1101). */
const WARNING_COPY: Readonly<
  Record<RegistryOutOfUse['state'], { readonly code: RegistryWarningDto['code']; readonly key: I18nPath }>
> = {
  removed: { code: 'PLUGIN_REGISTRY_REMOVED', key: 'errors.plugin.registry_warning_removed' },
  switched_off: { code: 'PLUGIN_REGISTRY_SWITCHED_OFF', key: 'errors.plugin.registry_warning_switched_off' },
};

/**
 * The warning an answer carries about the registry a version came from, or null
 * when that registry is in use. Undefined, when the registry could not be read
 * after a write committed, stays undefined, so the answer leaves the warning out.
 */
export function presentRegistryWarning(outOfUse: RegistryOutOfUse | null): RegistryWarningDto | null;
export function presentRegistryWarning(
  outOfUse: RegistryOutOfUse | null | undefined,
): RegistryWarningDto | null | undefined;
export function presentRegistryWarning(
  outOfUse: RegistryOutOfUse | null | undefined,
): RegistryWarningDto | null | undefined {
  if (outOfUse === null || outOfUse === undefined) {
    return outOfUse;
  }

  const { registrySlug, state } = outOfUse;
  const { code, key } = WARNING_COPY[state];

  return { code, message: t(key, { registrySlug }), registrySlug };
}
