import { ManifestErrorCode, PluginManifestValidationError } from './errors.js';
import { validatePluginManifest } from './manifest-validator.js';
import type { PluginManifest } from './manifest.types.js';
import {
  fixedOutboundDomains,
  outboundDomainSettings,
  outboundSettingFormatOf,
  outboundSettingTitleOf,
  parseOutboundDomain,
} from './outbound-domains.js';
import { buildPluginManifest } from './testing/manifest-fixture.js';

const SCHEMA = {
  type: 'object',
  properties: {
    address: { type: 'string', format: 'uri', title: 'Server address' },
    host: { type: 'string', format: 'hostname' },
    contact: { type: 'string', format: 'email' },
    plain: { type: 'string', title: 5 },
    port: { type: 'integer' },
    anything: true,
  },
};

const naming = (
  outboundDomains: PluginManifest['network']['outboundDomains'],
  config: PluginManifest['config'] = { server: { schema: SCHEMA, secrets: [] } },
): PluginManifest => buildPluginManifest({ network: { outboundDomains }, config });

const issuesOf = (manifest: unknown): PluginManifestValidationError['issues'] => {
  try {
    validatePluginManifest(manifest, { bgeVersion: '0.3.0', defaultLocale: 'en' });
  } catch (err) {
    if (err instanceof PluginManifestValidationError) {
      return err.issues;
    }

    throw err;
  }

  return [];
};

describe('parseOutboundDomain (#1332)', () => {
  it.each([
    ['api.example.com', { hostname: 'api.example.com', port: null }],
    ['api.example.com:8443', { hostname: 'api.example.com', port: 8443 }],
    ['api.example.com:443', { hostname: 'api.example.com', port: 443 }],
    ['api.example.com:65535', { hostname: 'api.example.com', port: 65535 }],
    ['example.xn--p1ai:1', { hostname: 'example.xn--p1ai', port: 1 }],
  ])("reads '%s'", (entry, host) => {
    expect(parseOutboundDomain(entry)).toEqual(host);
  });

  it.each([
    'api.example.com:',
    'api.example.com:0',
    'api.example.com:080',
    'api.example.com:65536',
    'api.example.com:abc',
    'api.example.com:80:80',
    'api.example.com:80/x',
    ':80',
    '192.168.1.20:80',
    'nas:8000',
    '*.example.com:80',
    '',
  ])("refuses '%s'", (entry) => {
    expect(parseOutboundDomain(entry)).toBeNull();
  });
});

describe('the entries of network.outboundDomains (#1293)', () => {
  it('splits fixed hosts from settings, each in manifest order', () => {
    const manifest = naming([{ setting: 'host' }, 'b.example.com', { setting: 'address' }, 'a.example.com:8443']);

    expect(fixedOutboundDomains(manifest)).toEqual(['b.example.com', 'a.example.com:8443']);
    expect(outboundDomainSettings(manifest)).toEqual(['host', 'address']);
  });

  it.each([
    ['address', 'uri'],
    ['host', 'hostname'],
    ['contact', null],
    ['plain', null],
    ['port', null],
    ['anything', null],
    ['missing', null],
    ['toString', null],
  ])("reads the format of the setting '%s' as %s", (setting, format) => {
    expect(outboundSettingFormatOf(naming([]), setting)).toBe(format);
  });

  it('has no format for any setting when the plugin has no server settings', () => {
    expect(outboundSettingFormatOf(naming([], {}), 'host')).toBeNull();
  });

  it.each([
    ['address', 'Server address'],
    ['host', null],
    ['plain', null],
    ['missing', null],
  ])("reads the title of the setting '%s' as %s", (setting, title) => {
    expect(outboundSettingTitleOf(naming([]), setting)).toBe(title);
  });

  it('accepts settings that hold a web address or a host name, beside fixed hosts', () => {
    expect(issuesOf(naming(['api.example.com', { setting: 'address' }, { setting: 'host' }]))).toEqual([]);
  });

  it.each([
    ['undeclared', { setting: 'missing' }, undefined],
    ['undeclared', { setting: 'host' }, {}],
    ['undeclared', { setting: 'host' }, { household: { required: false, schema: SCHEMA, secrets: [] } }],
    ['not-a-host', { setting: 'contact' }, undefined],
    ['not-a-host', { setting: 'port' }, undefined],
    [
      'secret',
      { setting: 'token' },
      { server: { schema: SCHEMA, secrets: [{ name: 'token', label: 'Token', required: false }] } },
    ],
  ])('refuses a setting as %s: %j', (reason, entry, config) => {
    const manifest = config === undefined ? naming([entry]) : naming([entry], config);

    expect(issuesOf(manifest)).toContainEqual(
      expect.objectContaining({
        code: ManifestErrorCode.OUTBOUND_DOMAIN_SETTING_INVALID,
        path: 'network.outboundDomains[0].setting',
        params: { name: entry.setting, reason },
      }),
    );
  });

  it('names a setting listed twice at its own place in the list', () => {
    expect(issuesOf(naming(['api.example.com', { setting: 'host' }, { setting: 'host' }]))).toEqual([
      expect.objectContaining({
        code: ManifestErrorCode.OUTBOUND_DOMAIN_DUPLICATE,
        path: 'network.outboundDomains[2]',
        params: { name: 'host' },
      }),
    ]);
  });

  it('never takes a fixed host and a setting of the same name for duplicates', () => {
    expect(issuesOf(naming(['host', { setting: 'host' }])).map(({ code }) => code)).toEqual([
      ManifestErrorCode.OUTBOUND_DOMAIN_INVALID,
    ]);
  });

  it('takes one host with and without a port for two entries (#1332)', () => {
    expect(issuesOf(naming(['api.example.com', 'api.example.com:8443']))).toEqual([]);
  });

  it.each(['configured', [{ setting: '' }], [{ setting: 'host', port: 80 }], [{}], [5]])(
    'refuses %j as a shape',
    (outboundDomains) => {
      const manifest = { ...naming([]), network: { outboundDomains } };

      expect(issuesOf(manifest).map(({ code }) => code)).toContain(ManifestErrorCode.SCHEMA_INVALID);
    },
  );
});
