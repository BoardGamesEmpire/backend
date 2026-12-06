import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { PluginSettingsUndeclaredError } from './config-schema.errors';
import { PluginConfigSchemaService } from './plugin-config-schema.service';
import {
  declaredSecretsOf,
  settingsSchemaTargetOf,
  warmSettingsSchemas,
  writableSettingsSchemaTargetOf,
} from './settings-part';

describe('settings parts (#581)', () => {
  const serverSchema = { type: 'object', properties: { region: { type: 'string' } } };
  const householdSchema = { type: 'object', properties: { channel: { type: 'string' } } };
  const manifest = buildPluginManifest({
    scope: 'household',
    config: { server: { schema: serverSchema }, household: { schema: householdSchema, required: false } },
  });

  it("names each part's own schema as its target, under the plugin and its version", () => {
    expect(settingsSchemaTargetOf(manifest, 'server')).toEqual({
      slug: 'demo-sink',
      version: '1.2.0',
      schema: serverSchema,
    });
    expect(settingsSchemaTargetOf(manifest, 'household')).toEqual({
      slug: 'demo-sink',
      version: '1.2.0',
      schema: householdSchema,
    });
  });

  it('has no target for a part the manifest leaves out', () => {
    expect(settingsSchemaTargetOf(manifest, 'user')).toBeNull();
  });

  it("lists a part's declared secrets in its order, and none for a part the manifest leaves out", () => {
    const withSecrets = buildPluginManifest({
      config: {
        server: {
          schema: serverSchema,
          secrets: [
            { name: 'webhookUrl', label: 'Webhook', required: false },
            { name: 'apiKey', label: 'API key', required: true },
          ],
        },
      },
    });

    expect(declaredSecretsOf(withSecrets, 'server').map((secret) => secret.name)).toEqual(['webhookUrl', 'apiKey']);
    expect(declaredSecretsOf(withSecrets, 'household')).toEqual([]);
  });

  it('refuses a write to a part the manifest leaves out, naming the plugin and the part', () => {
    expect(() => writableSettingsSchemaTargetOf(manifest, 'user')).toThrow(
      expect.objectContaining({
        constructor: PluginSettingsUndeclaredError,
        slug: 'demo-sink',
        part: 'user',
        message: "Plugin 'demo-sink' has no user settings",
      }),
    );
    expect(writableSettingsSchemaTargetOf(manifest, 'household').schema).toBe(householdSchema);
  });

  it('warms every part the manifest declares, and only those (#697)', () => {
    const configSchema = new PluginConfigSchemaService();
    const warm = jest.spyOn(configSchema, 'warm');

    warmSettingsSchemas(configSchema, manifest);

    expect(warm.mock.calls.map(([target]) => target.schema)).toEqual([householdSchema, serverSchema]);
  });

  it('warms quietly past a part whose schema cannot be used', () => {
    const configSchema = new PluginConfigSchemaService();
    const broken = buildPluginManifest({ config: { server: { schema: { type: 'no-such-type' } } } });

    expect(() => warmSettingsSchemas(configSchema, broken)).not.toThrow();
  });
});
