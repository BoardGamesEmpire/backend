import { buildPluginManifest } from './manifest-fixture.js';

// The fixture is every manifest spec's baseline, so a part override that
// merged wrongly would pass or fail a validator rule for the wrong reason (#581).
describe('buildPluginManifest config overrides (#581)', () => {
  it('keeps the baseline server part, with its secret, when no part is named', () => {
    const { config } = buildPluginManifest();

    expect(config.server?.secrets).toEqual([{ name: 'webhookUrl', label: 'Webhook URL', required: false }]);
    expect(config.household).toBeUndefined();
    expect(config.user).toBeUndefined();
  });

  it('defaults the secrets of a part an override leaves them out of, as the manifest schema does', () => {
    const { config } = buildPluginManifest({
      config: {
        household: { required: true, schema: { type: 'object' } },
        server: { schema: { type: 'object' } },
        user: { required: false, schema: { type: 'object' } },
      },
    });

    expect(config.household?.secrets).toEqual([]);
    expect(config.server?.secrets).toEqual([]);
    expect(config.user?.secrets).toEqual([]);
  });

  it('keeps the secrets an override names', () => {
    const secrets = [{ name: 'token', label: 'Token', required: true }];

    const { config } = buildPluginManifest({
      config: { user: { required: false, schema: { type: 'object' }, secrets } },
    });

    expect(config.user?.secrets).toEqual(secrets);
  });

  it('replaces only the parts it names, leaving the others as they were', () => {
    const { config } = buildPluginManifest({
      config: { household: { required: false, schema: { type: 'object' } } },
    });

    expect(config.household).toBeDefined();
    expect(config.server?.secrets).toHaveLength(1);
  });

  it.each(['household', 'server', 'user'] as const)(
    'leaves the %s part out when an override sets it to undefined',
    (part) => {
      const { config } = buildPluginManifest({ config: { [part]: undefined } });

      expect(config).not.toHaveProperty(part);
    },
  );
});
