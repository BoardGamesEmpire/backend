import type { PluginManifest, PluginServerSettings, PluginSettings, PluginUnitSettings } from '../manifest.types.js';

/** A settings part as an author may write it: `secrets` may be left out, as the manifest schema defaults it (#581). */
type SettingsPartOverride<Settings extends PluginServerSettings> = Omit<Settings, 'secrets'> &
  Partial<Pick<Settings, 'secrets'>>;

/**
 * The `config` override (#581): it merges per part, so a part named here
 * replaces the baseline's part of that name and the others stay. A part set
 * to `undefined` is left out of the manifest.
 */
export interface PluginSettingsOverrides {
  readonly household?: SettingsPartOverride<PluginUnitSettings>;
  readonly server?: SettingsPartOverride<PluginServerSettings>;
  readonly user?: SettingsPartOverride<PluginUnitSettings>;
}

/**
 * Deep-partial override shape for fixtures — nested objects merge one level
 * deep, arrays and scalars replace. Enough for the validator matrix without
 * dragging in a merge library.
 */
export interface PluginManifestOverrides extends Partial<
  Omit<PluginManifest, 'permissions' | 'events' | 'network' | 'storage' | 'jobs' | 'config'>
> {
  readonly config?: PluginSettingsOverrides;
  readonly events?: Partial<PluginManifest['events']>;
  readonly jobs?: Partial<PluginManifest['jobs']>;
  readonly network?: Partial<PluginManifest['network']>;
  readonly permissions?: Partial<PluginManifest['permissions']>;
  readonly storage?: Partial<PluginManifest['storage']>;
}

/**
 * A fully valid baseline manifest (slug `acme.demo-sink`) exercising every
 * section. Specs and later phases mutate from here; keeping the happy path
 * in ONE place means a rule change breaks exactly one fixture.
 */
export const buildPluginManifest = (overrides: PluginManifestOverrides = {}): PluginManifest => {
  const base: PluginManifest = {
    slug: 'acme.demo-sink',
    version: '1.2.0',
    bgeCompat: '>=0.1.0',
    category: 'feedback-sink',
    scope: 'server',
    executionMode: 'in-process',
    displayName: { en: 'Demo Sink', de: 'Demo-Senke' },
    description: 'Reference plugin fixture used by the validator test matrix.',
    features: [
      {
        name: 'weekly-digest',
        displayName: { en: 'Weekly digest' },
        description: { en: 'Sends a weekly summary of collected feedback.' },
      },
    ],
    permissions: {
      // Bare form — the plugin|acme.demo-sink|… envelope is generated.
      declares: ['manage:digest'],
      checks: [
        {
          slug: 'manage:digest',
          required: true,
          reason: { en: 'Stores and manages the digest configuration it owns.' },
          consentScope: 'server',
        },
        {
          slug: 'feedback:read',
          required: false,
          reason: { en: 'Reads submitted feedback to compose the weekly digest.' },
          feature: 'weekly-digest',
          consentScope: 'server',
        },
      ],
    },
    events: {
      subscribes: ['feedback.created', 'feedback.*'],
      emits: ['plugin.acme.demo-sink.digest-sent'],
    },
    topics: [
      {
        name: 'digest.preferences',
        displayName: { en: 'Digest preferences' },
        description: { en: 'Per-user digest delivery preferences.' },
        scope: 'user',
        payloadSchemaVersion: 1,
      },
    ],
    network: { outboundDomains: ['api.example.com'] },
    storage: {
      ownTables: ['digests'],
      readsCore: ['Feedback'],
      writesCore: [],
    },
    jobs: {
      queues: ['plugin.acme.demo-sink.digest'],
      schedules: [{ name: 'weekly-digest', cron: '0 9 * * 1' }],
    },
    config: {
      // A webhook URL is a credential, so the baseline declares it as a
      // plugin secret, never as a property of the schema (#581).
      server: {
        schema: { type: 'object' },
        secrets: [{ name: 'webhookUrl', label: 'Webhook URL', required: false }],
      },
    },
    metadataSchemaVersion: 1,
  };

  return {
    ...base,
    ...overrides,
    permissions: { ...base.permissions, ...overrides.permissions },
    events: { ...base.events, ...overrides.events },
    network: { ...base.network, ...overrides.network },
    storage: { ...base.storage, ...overrides.storage },
    jobs: { ...base.jobs, ...overrides.jobs },
    config: mergeSettings(base.config, overrides.config ?? {}),
  };
};

/** Each part the override names replaces the baseline's, with `secrets` defaulted as the schema defaults it. */
const mergeSettings = (base: PluginSettings, overrides: PluginSettingsOverrides): PluginSettings => {
  const merged: PluginSettings = { ...base };

  if ('household' in overrides) {
    if (overrides.household === undefined) {
      delete merged.household;
    } else {
      merged.household = withSecrets(overrides.household);
    }
  }

  if ('server' in overrides) {
    if (overrides.server === undefined) {
      delete merged.server;
    } else {
      merged.server = withSecrets(overrides.server);
    }
  }

  if ('user' in overrides) {
    if (overrides.user === undefined) {
      delete merged.user;
    } else {
      merged.user = withSecrets(overrides.user);
    }
  }

  return merged;
};

function withSecrets<Settings extends PluginServerSettings>(
  part: SettingsPartOverride<Settings>,
): SettingsPartOverride<Settings> & Pick<Settings, 'secrets'> {
  return { ...part, secrets: part.secrets ?? [] };
}
