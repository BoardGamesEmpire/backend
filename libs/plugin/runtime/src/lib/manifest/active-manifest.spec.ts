import { PluginGrantScope } from '@bge/database';
import type { PluginSettingsPart } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest, validatePluginManifest } from '@boardgamesempire/plugin-manifest';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { activeManifestOf } from './active-manifest';

describe('activeManifestOf (#1151)', () => {
  let configSchema: PluginConfigSchemaService;

  beforeEach(() => {
    configSchema = new PluginConfigSchemaService();
  });

  const activeManifest = (overrides: Parameters<typeof buildPluginManifest>[0] = {}) =>
    activeManifestOf(
      validatePluginManifest(buildPluginManifest(overrides), { bgeVersion: '1.0.0', defaultLocale: 'en' }),
      configSchema,
    );

  /** Settings as a unit holds them: the document, and no plugin secrets yet (#581). */
  const held = (document: unknown) => ({ document, secrets: new Set<string>() });

  const householdUnder = (schema: Record<string, unknown>) =>
    activeManifest({ scope: 'household', config: { household: { schema, required: false } } });

  describe('householdSurface', () => {
    it('is true for a household-scope manifest', () => {
      expect(activeManifest({ scope: 'household' }).householdSurface).toBe(true);
    });

    it('is false for a server-scope manifest: no household can hold a unit enablement under it', () => {
      expect(activeManifest({ scope: 'server' }).householdSurface).toBe(false);
    });
  });

  it('lists each requested permission at the decision scope its consent scope maps to', () => {
    const manifest = activeManifest({
      scope: 'household',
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

    expect(manifest.requested).toEqual([
      { slug: 'plugin|acme.demo-sink|manage:digest', scopeType: PluginGrantScope.Server },
      { slug: 'read:game:public', scopeType: PluginGrantScope.Household },
    ]);
  });

  describe('parts (#581)', () => {
    it('says which settings parts the manifest declares', () => {
      const manifest = activeManifest({
        scope: 'household',
        config: { server: undefined, household: { schema: { type: 'object' }, required: false } },
      });

      expect(manifest.parts).toEqual({ household: true, server: false, user: false });
    });

    it('declares none for a manifest whose config holds no part', () => {
      expect(activeManifest({ config: { server: undefined } }).parts).toEqual({
        household: false,
        server: false,
        user: false,
      });
    });
  });

  describe('judgeSettings', () => {
    const webhookSchema = {
      type: 'object',
      required: ['webhookUrl'],
      properties: { webhookUrl: { type: 'string' } },
    };

    it('judges each part against its own schema (#581)', () => {
      const manifest = activeManifest({
        scope: 'household',
        config: {
          server: { schema: { type: 'object', required: ['region'], properties: { region: { type: 'string' } } } },
          household: { schema: webhookSchema, required: false },
        },
      });
      const serverDocument = held({ region: 'eu' });
      const householdDocument = held({ webhookUrl: 'https://x.test' });

      expect(manifest.judgeSettings('server', serverDocument)).toBe('conforms');
      expect(manifest.judgeSettings('household', householdDocument)).toBe('conforms');
      // Each document fails the other part's schema: no part judges by another's.
      expect(manifest.judgeSettings('server', householdDocument)).toBe('rejected');
      expect(manifest.judgeSettings('household', serverDocument)).toBe('rejected');
    });

    it.each<PluginSettingsPart>(['server', 'household', 'user'])(
      'a missing %s part judges any document as conforming (#581)',
      (part) => {
        // Nothing can be written to a part the manifest leaves out, so there
        // is nothing there for a unit to fail.
        const manifest = activeManifest({ scope: 'household', config: { server: undefined } });

        expect(manifest.judgeSettings(part, held({ anything: 42 }))).toBe('conforms');
        expect(manifest.judgeSettings(part, held(null))).toBe('conforms');
      },
    );

    it('reads a document the schema accepts as conforming', () => {
      expect(householdUnder(webhookSchema).judgeSettings('household', held({ webhookUrl: 'https://x.test' }))).toBe(
        'conforms',
      );
    });

    it('reads a document the schema rejects as rejected', () => {
      const manifest = householdUnder(webhookSchema);

      expect(manifest.judgeSettings('household', held({ webhookUrl: 42 }))).toBe('rejected');
      expect(manifest.judgeSettings('household', held({}))).toBe('rejected');
    });

    it.each([null, [], 'text', 7])('reads a retained %p as rejected, never throwing (#390)', (document) => {
      // The permissive schema accepts anything, so only the shape check can
      // reject these: a household's document is a plain object or nothing.
      expect(householdUnder({}).judgeSettings('household', held(document))).toBe('rejected');
    });

    // An update can name a setting that already holds a value. A write of that
    // value would be refused, so the stored one is no better (#1293).
    it('reads a stored setting that names no host, where the plugin takes one from it, as rejected (#1293)', () => {
      const manifest = activeManifest({
        scope: 'household',
        network: { outboundDomains: [{ setting: 'address' }] },
        config: {
          server: { schema: { type: 'object', properties: { address: { type: 'string', format: 'uri' } } } },
          household: { schema: {}, required: false },
        },
      });

      expect(manifest.judgeSettings('server', held({ address: 'tcp://nas:9000' }))).toBe('rejected');
      expect(manifest.judgeSettings('server', held({ address: 'http://nas:9000' }))).toBe('conforms');
      expect(manifest.judgeSettings('server', held({}))).toBe('conforms');
      expect(manifest.judgeSettings('household', held({ address: 'tcp://nas:9000' }))).toBe('conforms');
    });

    it('reads an empty document under a schema of {} as conforming', () => {
      expect(householdUnder({}).judgeSettings('household', held({}))).toBe('conforms');
    });

    it.each([
      ['a schema that cannot compile', { type: 'no-such-type' }],
      ['an asynchronous schema', { $async: true }],
    ])('reads %s as schema-unusable', (_label, schema) => {
      expect(householdUnder(schema).judgeSettings('household', held({}))).toBe('schema-unusable');
    });

    it('reads an unusable schema in one part as schema-unusable for that part alone (#581)', () => {
      const manifest = householdUnder({ type: 'no-such-type' });

      expect(manifest.judgeSettings('household', held({}))).toBe('schema-unusable');
      expect(manifest.judgeSettings('server', held({}))).toBe('conforms');
    });

    it.each([[[]], [null]])(
      'ranks an unusable schema above a %p document: nothing is learned about the document',
      (document) => {
        expect(householdUnder({ type: 'no-such-type' }).judgeSettings('household', held(document))).toBe(
          'schema-unusable',
        );
      },
    );

    it('reads a document the validator cannot get through as rejected, not as a throw', () => {
      // A recursive schema over a document nested deep enough overflows the
      // stack inside the validator. Every read of the unit judges its stored
      // document, so the throw would fail each of them.
      const recursive = {
        $ref: '#/$defs/node',
        $defs: { node: { type: 'object', properties: { child: { $ref: '#/$defs/node' } } } },
      };
      let document: Record<string, unknown> = {};

      for (let level = 0; level < 200_000; level++) {
        document = { child: document };
      }

      const manifest = householdUnder(recursive);

      expect(manifest.judgeSettings('household', held(document))).toBe('rejected');
      expect(manifest.judgeSettings('household', held({ child: {} }))).toBe('conforms');
    });

    describe('plugin secrets (#581)', () => {
      const secret = (name: string, required: boolean) => ({ name, label: { en: name }, required });
      const holding = (document: unknown, ...secrets: string[]) => ({ document, secrets: new Set(secrets) });

      /**
       * Server settings that require `token`, beside an optional `webhookUrl`,
       * and household settings that require `apiKey`.
       */
      const withSecrets = () =>
        activeManifest({
          scope: 'household',
          config: {
            server: { schema: {}, secrets: [secret('token', true), secret('webhookUrl', false)] },
            household: { schema: webhookSchema, required: false, secrets: [secret('apiKey', true)] },
          },
        });

      it('a Server unit missing a required secret needs configuration, and no unit is served (#581)', () => {
        const manifest = withSecrets();

        expect(manifest.judgeSettings('server', holding({}))).toBe('rejected');
        // An optional secret neither cures nor fails anything.
        expect(manifest.judgeSettings('server', holding({}, 'webhookUrl'))).toBe('rejected');
        expect(manifest.judgeSettings('server', holding({}, 'token'))).toBe('conforms');
      });

      it('a household missing a required household secret needs configuration (#581)', () => {
        const manifest = withSecrets();
        const document = { webhookUrl: 'https://x.test' };

        expect(manifest.judgeSettings('household', holding(document))).toBe('rejected');
        // The server's secret is no answer for the household's.
        expect(manifest.judgeSettings('household', holding(document, 'token'))).toBe('rejected');
        expect(manifest.judgeSettings('household', holding(document, 'apiKey'))).toBe('conforms');
        // A set secret does not cure a document the schema rejects.
        expect(manifest.judgeSettings('household', holding({}, 'apiKey'))).toBe('rejected');
      });

      it('a secret no part declares counts for nothing (#581)', () => {
        const manifest = withSecrets();

        // A name the manifest stopped declaring is kept but withheld: it
        // neither cures a required secret nor fails anything.
        expect(manifest.judgeSettings('server', holding({}, 'token', 'retired'))).toBe('conforms');
        expect(manifest.judgeSettings('server', holding({}, 'retired'))).toBe('rejected');
        expect(householdUnder({}).judgeSettings('household', holding({}, 'retired'))).toBe('conforms');
      });

      it('ranks an unusable schema above a missing secret: nothing is learned about the settings (#581)', () => {
        const manifest = activeManifest({
          scope: 'household',
          config: {
            household: { schema: { type: 'no-such-type' }, required: false, secrets: [secret('apiKey', true)] },
          },
        });

        expect(manifest.judgeSettings('household', holding({}))).toBe('schema-unusable');
      });

      it('says which parts require a secret, so a reader reads set names only for those (#581)', () => {
        expect(withSecrets().requiresSecrets).toEqual({ household: true, server: true, user: false });
        // An optional secret is never read for conformance.
        expect(
          activeManifest({ config: { server: { schema: {}, secrets: [secret('webhookUrl', false)] } } })
            .requiresSecrets,
        ).toEqual({ household: false, server: false, user: false });
      });
    });

    it('rethrows an error from the validator that is not about the schema', () => {
      const manifest = householdUnder({});
      jest.spyOn(configSchema, 'validate').mockImplementation(() => {
        throw new TypeError('validator broke');
      });

      expect(() => manifest.judgeSettings('household', held({}))).toThrow(TypeError);
    });
  });
});
