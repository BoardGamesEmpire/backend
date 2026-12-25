import type { I18nMessage, I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import type { PluginRegistryReadError, PluginRegistryUnreachableReason } from '@bge/plugin-artifacts';
import {
  PluginRegistryIdentityMismatchError,
  PluginRegistryIndexMalformedError,
  PluginRegistryUnreachableError,
} from '@bge/plugin-artifacts';

/**
 * One message per reason a plugin registry could not be read (#1097). Each
 * ends by saying that installing by link or upload still works. The keys are
 * spelled out, as the download copy's are, so a renamed key fails the type
 * check and a reason added without copy fails the record.
 */
const REGISTRY_UNREACHABLE_COPY: Readonly<Record<PluginRegistryUnreachableReason, I18nPath>> = {
  'blocked-by-policy': 'errors.plugin.registry_unreachable_blocked_by_policy',
  'invalid-link': 'errors.plugin.registry_unreachable_invalid_link',
  'redirect-blocked': 'errors.plugin.registry_unreachable_redirect_blocked',
  'redirect-insecure': 'errors.plugin.registry_unreachable_redirect_insecure',
  timeout: 'errors.plugin.registry_unreachable_timeout',
  'too-large': 'errors.plugin.registry_unreachable_too_large',
  'too-many-redirects': 'errors.plugin.registry_unreachable_too_many_redirects',
  unreachable: 'errors.plugin.registry_unreachable_unreachable',
  'upstream-status': 'errors.plugin.registry_unreachable_upstream_status',
};

/**
 * Why a registry's index could not be read, as the server admin is told it:
 * the message, and the fields the refusal carries besides the registry's slug.
 * The exception filter and the read of every registry both take it from here,
 * so a failure reads the same in both (#1101).
 */
export const describeRegistryReadError = (
  error: PluginRegistryReadError,
): { fields: Record<string, unknown>; message: I18nMessage } => {
  if (error instanceof PluginRegistryUnreachableError) {
    return {
      message: t(REGISTRY_UNREACHABLE_COPY[error.reason], { upstreamStatus: error.upstreamStatus }),
      fields: { reason: error.reason, upstreamStatus: error.upstreamStatus },
    };
  }

  if (error instanceof PluginRegistryIndexMalformedError) {
    return { message: t('errors.plugin.registry_index_malformed'), fields: {} };
  }

  if (error instanceof PluginRegistryIdentityMismatchError) {
    return {
      message: t('errors.plugin.registry_identity_mismatch'),
      fields: { indexSlug: error.indexSlug },
    };
  }

  return {
    message: t('errors.plugin.registry_schema_unsupported'),
    fields: { registrySchemaVersion: error.registrySchemaVersion },
  };
};
