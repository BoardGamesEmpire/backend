import { PluginGrantScope } from '@bge/database';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import { StoredActiveManifestReader } from './stored-active-manifest.reader';

describe('StoredActiveManifestReader (#577, #1151)', () => {
  const reader = new StoredActiveManifestReader(
    buildPluginModuleOptions({ bgeVersion: '0.0.0' }),
    new PluginConfigSchemaService(),
  );

  const manifest = buildPluginManifest({
    scope: 'household',
    config: {
      household: { schema: { type: 'object', properties: { channel: { type: 'string' } } }, required: false },
    },
    permissions: {
      declares: ['manage:digest'],
      checks: [
        {
          slug: 'manage:digest',
          required: true,
          reason: { en: 'Stores and manages the digest configuration it owns.' },
          consentScope: 'server',
        },
        {
          slug: 'read:game:public',
          required: false,
          reason: { en: 'Reads the public catalog to compose the digest.' },
          consentScope: 'household',
        },
      ],
    },
  });

  it('answers the active manifest, mapping each requested permission to its decision scope', () => {
    const result = reader.read({ slug: 'acme.demo-sink', version: '1.2.0', manifestJson: manifest });

    expect(result).toEqual({
      valid: true,
      manifest: expect.objectContaining({
        requested: [
          { slug: 'plugin|acme.demo-sink|manage:digest', scopeType: PluginGrantScope.Server },
          { slug: 'read:game:public', scopeType: PluginGrantScope.Household },
        ],
        householdSurface: true,
      }),
    });
  });

  it('answers a manifest whose settings parts judge documents (#1151, #581)', () => {
    const result = reader.read({ slug: 'acme.demo-sink', version: '1.2.0', manifestJson: manifest });
    const held = (document: unknown) => ({ document, secrets: new Set<string>() });

    // The household part types channel as a string.
    expect(result.valid && result.manifest.judgeSettings('household', held({ channel: 'general' }))).toBe('conforms');
    expect(result.valid && result.manifest.judgeSettings('household', held({ channel: 42 }))).toBe('rejected');
    expect(result.valid && result.manifest.parts).toEqual({ household: true, server: true, user: false });
  });

  it('reports a manifest whose version disagrees with the row as invalid', () => {
    const result = reader.read({ slug: 'acme.demo-sink', version: '9.9.9', manifestJson: manifest });

    expect(result).toEqual({ valid: false, detail: expect.stringContaining("'9.9.9'") });
  });

  it('reports a manifest that fails validation as invalid', () => {
    const result = reader.read({ slug: 'x', version: '1.0.0', manifestJson: { slug: 'x' } });

    // The issues themselves: the rejection already says re-validation failed.
    expect(result).toEqual({ valid: false, detail: expect.stringContaining('version') });
    expect(result).not.toEqual(expect.objectContaining({ detail: expect.stringContaining('re-validation') }));
  });
});
