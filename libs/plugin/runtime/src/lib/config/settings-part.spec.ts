import { EncryptionService } from '@bge/services';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { PluginSecretService } from '../secrets/plugin-secret.service';
import type { PluginConfigIssue } from './config-schema.errors';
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
      slug: 'acme.demo-sink',
      version: '1.2.0',
      schema: serverSchema,
      hostSettings: new Map(),
    });
    expect(settingsSchemaTargetOf(manifest, 'household')).toEqual({
      slug: 'acme.demo-sink',
      version: '1.2.0',
      schema: householdSchema,
      hostSettings: new Map(),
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
        slug: 'acme.demo-sink',
        part: 'user',
        message: "Plugin 'acme.demo-sink' has no user settings",
      }),
    );
    expect(writableSettingsPartOf(manifest, 'household')).toEqual({
      target: { slug: 'acme.demo-sink', version: '1.2.0', schema: householdSchema, hostSettings: new Map() },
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

    describe('a setting the plugin takes a host from (#1293)', () => {
      const hostSchema = {
        type: 'object',
        properties: {
          'a/b': { type: 'string', format: 'uri' },
          address: { type: 'string', format: 'uri' },
          name: { type: 'string', format: 'hostname' },
          list: { type: 'array', items: { type: 'number' } },
          note: { type: 'string', format: 'uri' },
        },
      };
      const withHosts = buildPluginManifest({
        scope: 'household',
        network: { outboundDomains: [{ setting: 'address' }, { setting: 'name' }, { setting: 'a/b' }] },
        config: {
          server: { schema: hostSchema },
          household: { schema: hostSchema, required: false },
        },
      });
      const sent =
        (config: Record<string, unknown>, unit: 'household' | 'server' = 'server') =>
        () =>
          assertSentSettingsValid(configSchema, secretStore, writableSettingsPartOf(withHosts, unit), { config });
      const issuesOf = (config: Record<string, unknown>): readonly PluginConfigIssue[] => {
        try {
          sent(config)();
        } catch (err) {
          return (err as PluginConfigValidationError).issues;
        }

        return [];
      };

      it('is refused once when the schema admits a value that names no host', () => {
        expect(issuesOf({ address: 'ftp://nas' })).toEqual([
          { path: '/address', keyword: 'outbound-host', message: expect.any(String), params: { format: 'uri' } },
        ]);
      });

      it('is refused at the path the validator itself would give', () => {
        expect(issuesOf({ 'a/b': 'mailto:a@b.c' }).map(({ path }) => path)).toEqual(['/a~1b']);
      });

      it('is admitted when it names a host, and when it is left out', () => {
        expect(sent({ address: 'http://192.168.1.20:8000', name: 'nas' })).not.toThrow();
        expect(sent({})).not.toThrow();
      });

      it("keeps the schema's own issue alone for a value the schema refuses", () => {
        expect(issuesOf({ address: 'nas', name: 'a b' }).map(({ keyword, path }) => [path, keyword])).toEqual([
          ['/address', 'format'],
          ['/name', 'format'],
        ]);
      });

      it("adds nothing once the schema's list stops short", () => {
        const issues = issuesOf({ list: Array.from({ length: 101 }, () => 'x'), address: 'ftp://nas' });

        expect(issues).toHaveLength(101);
        expect(issues.at(-1)).toMatchObject({ keyword: 'more-issues' });
      });

      it('adds nothing to settings that could not be checked', () => {
        const uncheckable = { path: '', keyword: 'uncheckable', message: 'x', params: {} };
        const part = writableSettingsPartOf(withHosts, 'server');

        expect(() =>
          assertSentSettingsValid({ validate: () => [uncheckable] }, secretStore, part, {
            config: { address: 'ftp://nas' },
          }),
        ).toThrow(expect.objectContaining({ issues: [uncheckable] }));
      });

      it("is not judged as a host in a setting the manifest doesn't name, or in a household's settings", () => {
        expect(sent({ note: 'mailto:a@b.c' })).not.toThrow();
        expect(sent({ address: 'ftp://nas' }, 'household')).not.toThrow();
      });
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
