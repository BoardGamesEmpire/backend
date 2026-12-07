import { EncryptionService } from '@bge/services';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { PluginSecretService } from '../secrets/plugin-secret.service';
import { PluginConfigValidationError, PluginSettingsUndeclaredError } from './config-schema.errors';
import { PluginConfigSchemaService } from './plugin-config-schema.service';
import {
  assertSentSettingsValid,
  declaredSecretsOf,
  settingsSchemaTargetOf,
  warmSettingsSchemas,
  writableSettingsPartOf,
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
    expect(() => writableSettingsPartOf(manifest, 'user')).toThrow(
      expect.objectContaining({
        constructor: PluginSettingsUndeclaredError,
        slug: 'demo-sink',
        part: 'user',
        message: "Plugin 'demo-sink' has no user settings",
      }),
    );
    expect(writableSettingsPartOf(manifest, 'household')).toEqual({
      target: { slug: 'demo-sink', version: '1.2.0', schema: householdSchema },
      declared: [],
    });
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

  describe('assertSentSettingsValid (#581, #228)', () => {
    const configSchema = new PluginConfigSchemaService();
    const secretStore = new PluginSecretService(
      new EncryptionService({ get: () => 'the-servers-own-key' } as unknown as ConstructorParameters<
        typeof EncryptionService
      >[0]),
    );
    const withSecret = buildPluginManifest({
      config: {
        server: {
          schema: serverSchema,
          secrets: [
            { name: 'apiKey', label: 'API key', required: true },
            { name: 'webhookUrl', label: 'Webhook URL', required: false },
          ],
        },
      },
    });
    const part = writableSettingsPartOf(withSecret, 'server');
    const sentWith = (sent: Parameters<typeof assertSentSettingsValid>[3]) => () =>
      assertSentSettingsValid(configSchema, secretStore, part, sent);

    it("refuses the document's issues, then the secrets', together in one error naming the plugin", () => {
      expect(sentWith({ config: { region: 42 }, secrets: { apiKey: '', other: 'x' } })).toThrow(
        expect.objectContaining({
          constructor: PluginConfigValidationError,
          issues: [
            expect.objectContaining({ path: '/region' }),
            expect.objectContaining({ path: 'secrets.apiKey' }),
            expect.objectContaining({ path: 'secrets.other', keyword: 'secret-undeclared' }),
          ],
        }),
      );
    });

    it('judges only what is sent, and admits settings that conform', () => {
      expect(sentWith({})).not.toThrow();
      expect(sentWith({ config: { region: 'eu' } })).not.toThrow();
      expect(sentWith({ secrets: { apiKey: 'k-1' } })).not.toThrow();
      expect(sentWith({ secrets: { webhookUrl: null } })).not.toThrow();
      expect(sentWith({ secrets: { apiKey: '' } })).toThrow(PluginConfigValidationError);
      expect(sentWith({ config: { region: 42 } })).toThrow(PluginConfigValidationError);
    });

    // A required secret can be replaced, never taken away: a write that
    // cleared it would leave the unit unable to serve with a 200 (#581).
    it('refuses a clear of a required secret', () => {
      expect(sentWith({ secrets: { apiKey: null } })).toThrow(
        expect.objectContaining({
          constructor: PluginConfigValidationError,
          issues: [expect.objectContaining({ path: 'secrets.apiKey', keyword: 'secret-required-clear' })],
        }),
      );
    });
  });
});
