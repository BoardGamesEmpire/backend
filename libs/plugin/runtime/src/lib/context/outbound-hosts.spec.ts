import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { formatOutboundHost, isOutboundHostAllowed, outboundHostOfSetting, outboundHostsOf } from './outbound-hosts';

describe('outboundHostOfSetting (#1293)', () => {
  it.each([
    ['https://nas', 'nas', null],
    ['http://nas', 'nas', null],
    ['http://nas:8000/base?x=1#y', 'nas', 8000],
    ['http://192.168.1.20:8000', '192.168.1.20', 8000],
    ['http://[fd00::1]:9000', '[fd00::1]', 9000],
    ['HTTPS://Example.COM.', 'example.com', null],
    ['http://2130706433', '127.0.0.1', null],
    ['https://user:secret@nas/', 'nas', null],
  ])('reads the web address %s', (value, hostname, port) => {
    expect(outboundHostOfSetting(value, 'uri')).toEqual({ hostname, port });
  });

  // The URL parser drops a scheme's own port, written out or not. An admin who
  // writes 443 means 443, as an entry in a plugin manifest does (#1332).
  it.each([
    ['https://nas:443', 443],
    ['http://nas:80', 80],
    ['https://nas:80', 80],
    ['http://nas:443', 443],
    ['HTTPS://nas:0443/x', 443],
    ['https://[fd00::1]:443', 443],
    ['https://nas:', null],
    ['https://u:443@nas/', null],
    ['https://nas/a:443', null],
    ['https://nas?x=:443', null],
    ['https://nas#:443', null],
    ['https://[fd00::443]', null],
  ])('takes the port of %s as %s, only when the address names it (#1332)', (value, port) => {
    expect(outboundHostOfSetting(value, 'uri')).toMatchObject({ port });
  });

  it.each([
    'ftp://nas',
    'mailto:a@b.c',
    'urn:x:y',
    'nas',
    '//nas',
    ' https://nas',
    'http://',
    'http://nas:99999',
    '',
    // The schema's `uri` and the URL parser admit these, and nothing can
    // connect to port 0 or look up a name with an empty label.
    'https://nas:0',
    'http://[fd00::1]:0',
    'http://.',
    'http://..',
    'http://nas..',
    'http://a..b',
  ])("finds no host in the web address '%s'", (value) => {
    expect(outboundHostOfSetting(value, 'uri')).toBeNull();
  });

  it.each([
    ['nas', 'nas'],
    ['NAS.', 'nas'],
    ['192.168.1.20', '192.168.1.20'],
    ['api.example.com', 'api.example.com'],
  ])('reads the host name %s', (value, hostname) => {
    expect(outboundHostOfSetting(value, 'hostname')).toEqual({ hostname, port: null });
  });

  // Every one of these parses to `nas` once it stands after `http://`.
  it.each([
    'nas:80',
    'nas:8000',
    'nas/',
    'nas/x',
    'nas?',
    'nas#',
    '@nas',
    'a@nas',
    'n\tas',
    'nas ',
    '[fd00::1]',
    '.',
    '..',
    'nas..',
    'a..b',
    '',
  ])("finds no host in the host name '%s'", (value) => {
    expect(outboundHostOfSetting(value, 'hostname')).toBeNull();
  });

  it.each([5, null, undefined, true, {}, ['https://nas']])('finds no host in %j', (value) => {
    expect(outboundHostOfSetting(value, 'uri')).toBeNull();
    expect(outboundHostOfSetting(value, 'hostname')).toBeNull();
  });
});

describe('outboundHostsOf (#1293)', () => {
  const naming = (outboundDomains: PluginManifest['network']['outboundDomains']): PluginManifest =>
    buildPluginManifest({
      network: { outboundDomains },
      config: {
        server: {
          schema: {
            type: 'object',
            properties: {
              address: { type: 'string', format: 'uri', default: 'https://default.example.com' },
              host: { type: 'string', format: 'hostname' },
              note: { type: 'string' },
            },
          },
        },
      },
    });

  const shown = (manifest: PluginManifest, settings: Record<string, unknown>): string[] =>
    outboundHostsOf(manifest, settings).map(formatOutboundHost);

  it('lists fixed hosts and the hosts the settings hold, in manifest order', () => {
    const manifest = naming([{ setting: 'address' }, 'api.example.com:8443', { setting: 'host' }]);

    expect(shown(manifest, { address: 'http://nas:8000', host: 'printer' })).toEqual([
      'nas:8000',
      'api.example.com:8443',
      'printer',
    ]);
  });

  it('a schema default never opens a host (#1293)', () => {
    expect(shown(naming([{ setting: 'address' }]), {})).toEqual([]);
  });

  it.each([{}, { address: '' }, { address: 'ftp://nas' }, { address: 5 }, { address: null }])(
    'a missing or unusable setting leaves the other hosts, for %j (#1293)',
    (settings) => {
      expect(shown(naming(['api.example.com', { setting: 'address' }]), settings)).toEqual(['api.example.com']);
    },
  );

  it('reads only the settings the manifest names', () => {
    expect(shown(naming(['api.example.com']), { address: 'http://nas:8000', host: 'printer' })).toEqual([
      'api.example.com',
    ]);
  });

  it("never reads a host from an object's inherited members", () => {
    const settings: Record<string, unknown> = Object.create({ address: 'http://nas:8000' });

    expect(shown(naming([{ setting: 'address' }]), settings)).toEqual([]);
  });

  it('lists a host the settings repeat only once', () => {
    const manifest = naming(['api.example.com', { setting: 'address' }, { setting: 'host' }]);

    expect(shown(manifest, { address: 'https://API.example.com.', host: 'api.example.com' })).toEqual([
      'api.example.com',
    ]);
  });
});

describe('isOutboundHostAllowed (#1332)', () => {
  const hosts = [
    { hostname: 'api.example.com', port: null },
    { hostname: 'nas', port: 8443 },
  ];

  it.each([
    ['api.example.com', 80, true],
    ['api.example.com', 443, true],
    ['API.Example.com.', 443, true],
    ['api.example.com', 8443, false],
    ['nas', 8443, true],
    ['nas', 443, false],
    ['nas', 80, false],
    ['evil.example.com', 443, false],
    ['x.api.example.com', 443, false],
  ])('%s on port %i: %s', (hostname, port, allowed) => {
    expect(isOutboundHostAllowed(hosts, hostname, port)).toBe(allowed);
  });
});
