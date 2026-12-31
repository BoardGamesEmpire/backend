import type { AnalyticsRecipient } from '@bge/analytics-host';
import { AnalyticsRecipientsService } from '@bge/analytics-host';
import { PluginCategory } from '@bge/database';
import type { RunningServerPlugin } from '@bge/plugin';
import { PluginInventoryService } from '@bge/plugin';
import { createTestingModuleWithDb } from '@bge/testing';
import { serverVersion } from '@bge/version';
import { SERVER_DISCOVERY_SCHEMA_VERSION } from './constants';
import { ServerDiscoveryService } from './server-discovery.service';

// Mocked, so these specs hold whatever version the workspace is at.
jest.mock('@bge/version', () => ({ serverVersion: jest.fn() }));

/**
 * The complete set of top-level keys signed-in server discovery is documented
 * to expose (#78). Adding a field to ServerDiscoveryDto without updating this
 * list, or the reverse, fails the shape lock below.
 */
const DOCUMENTED_KEYS = ['discoverySchemaVersion', 'serverVersion', 'coreAreas', 'serverPlugins'].sort();

/**
 * The core areas this server ships today (#78). A key is added when a core
 * area ships (plays, chat, push), never by an admin switch.
 */
const DOCUMENTED_CORE_AREA_KEYS = ['events', 'friendships', 'households'].sort();

/** What the controller says of a registered user, or of an API key, whose owner is always one. */
const REGISTERED = { seesServerVersion: true };

describe('ServerDiscoveryService (#78)', () => {
  let service: ServerDiscoveryService;
  let inventory: { listRunningOnServer: jest.Mock<Promise<RunningServerPlugin[]>, [string?]> };
  let recipients: { among: jest.Mock<AnalyticsRecipient[], [readonly RunningServerPlugin[]]> };

  const recipient = (slug: string, recipientPrivacyPolicyUrl: string | null): AnalyticsRecipient => ({
    displayName: `Name of ${slug}`,
    id: `id-of-${slug}`,
    pluginId: `plugin-${slug}`,
    recipientPrivacyPolicyUrl,
    sink: { deliver: async () => undefined },
    slug,
  });

  beforeEach(async () => {
    jest.mocked(serverVersion).mockReturnValue('0.4.1');
    inventory = { listRunningOnServer: jest.fn().mockResolvedValue([]) };
    recipients = { among: jest.fn().mockReturnValue([]) };

    const { module } = await createTestingModuleWithDb({
      providers: [
        ServerDiscoveryService,
        { provide: PluginInventoryService, useValue: inventory },
        { provide: AnalyticsRecipientsService, useValue: recipients },
      ],
    });

    service = module.get(ServerDiscoveryService);
  });

  it('exposes exactly the documented top-level keys', async () => {
    const discovery = await service.getServerDiscovery(REGISTERED);

    expect(Object.keys(discovery).sort()).toEqual(DOCUMENTED_KEYS);
  });

  it('reports schema version 1', async () => {
    const discovery = await service.getServerDiscovery(REGISTERED);

    expect(SERVER_DISCOVERY_SCHEMA_VERSION).toBe(1);
    expect(discovery.discoverySchemaVersion).toBe(1);
  });

  it('reports the server version the build was stamped with (#2018)', async () => {
    const discovery = await service.getServerDiscovery(REGISTERED);

    expect(discovery.serverVersion).toBe('0.4.1');
  });

  it('leaves serverVersion out altogether before the first release (#2018)', async () => {
    jest.mocked(serverVersion).mockReturnValue(undefined);

    const discovery = await service.getServerDiscovery(REGISTERED);

    expect(Object.keys(discovery)).not.toContain('serverVersion');
  });

  it('leaves only serverVersion out for a reader who may not see it (#2018)', async () => {
    const discovery = await service.getServerDiscovery({ seesServerVersion: false });

    expect(Object.keys(discovery).sort()).toEqual(DOCUMENTED_KEYS.filter((key) => key !== 'serverVersion'));
  });

  it('advertises exactly the shipped core areas, each on', async () => {
    const { coreAreas } = await service.getServerDiscovery(REGISTERED);

    expect(Object.keys(coreAreas).sort()).toEqual(DOCUMENTED_CORE_AREA_KEYS);
    expect(Object.values(coreAreas).every((offered) => offered === true)).toBe(true);
  });

  it('maps running plugins to slug, category and display name, in the order read', async () => {
    inventory.listRunningOnServer.mockResolvedValue([
      { slug: 'a', category: PluginCategory.DataGateway, displayName: 'A' },
      { slug: 'b', category: PluginCategory.FeedbackSink, displayName: 'B' },
    ]);

    const { serverPlugins } = await service.getServerDiscovery(REGISTERED);

    expect(serverPlugins).toEqual([
      { slug: 'a', category: PluginCategory.DataGateway, displayName: 'A' },
      { slug: 'b', category: PluginCategory.FeedbackSink, displayName: 'B' },
    ]);
  });

  it('passes the request locale through to the plugin read', async () => {
    await service.getServerDiscovery({ ...REGISTERED, locale: 'de' });

    expect(inventory.listRunningOnServer).toHaveBeenCalledWith('de');
  });

  it('returns an empty plugin list when none is running', async () => {
    const { serverPlugins } = await service.getServerDiscovery(REGISTERED);

    expect(serverPlugins).toEqual([]);
  });

  it('names each analytics recipient by id, display name and policy address alone (#49)', async () => {
    const running = [{ slug: 'vendor', category: PluginCategory.AnalyticsSink, displayName: 'Name of vendor' }];
    inventory.listRunningOnServer.mockResolvedValue(running);
    recipients.among.mockReturnValue([
      recipient('vendor', 'https://vendor.example.test/privacy'),
      recipient('own', null),
    ]);

    const discovery = await service.getServerDiscovery(REGISTERED);

    expect(recipients.among).toHaveBeenCalledWith(running);
    expect(JSON.parse(JSON.stringify(discovery)).analyticsRecipients).toStrictEqual([
      {
        id: 'id-of-vendor',
        displayName: 'Name of vendor',
        recipientPrivacyPolicyUrl: 'https://vendor.example.test/privacy',
      },
      { id: 'id-of-own', displayName: 'Name of own', recipientPrivacyPolicyUrl: null },
    ]);
  });

  it('leaves analyticsRecipients out altogether when there is no recipient (#49)', async () => {
    const discovery = await service.getServerDiscovery(REGISTERED);

    expect(JSON.parse(JSON.stringify(discovery))).not.toHaveProperty('analyticsRecipients');
  });
});
