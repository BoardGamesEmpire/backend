import { PluginCategory, roleLoading } from '@bge/database';
import { dataGatewayProcessProduct, dataGatewayProductCheck } from '@bge/gateway-plugin-host';
import { ConfigService } from '@nestjs/config';
import * as path from 'node:path';
import { coordinatorPluginModuleOptions } from './plugin-module.options';

// The api's spec beside its own options pins the other side: between them,
// every plugin category loads in exactly one process role (#1083).
describe("the coordinator's plugin runtime options", () => {
  const options = coordinatorPluginModuleOptions(new ConfigService({ plugins: { pluginsRoot: '/srv/bge/plugins' } }));

  it('loads only data-gateway plugins (#1083)', () => {
    expect(options.loadCategories).toEqual([PluginCategory.DataGateway]);
  });

  it('labels its plugin load records with the process role the gateway worker asks about (#1083)', () => {
    expect(options.processRole).toBe('coordinator');
  });

  it("checks that a data-gateway plugin's product is a driver factory (#1083)", () => {
    expect(options.productChecks).toEqual({ [PluginCategory.DataGateway]: dataGatewayProductCheck });
  });

  // A data-gateway plugin that runs in a separate process is served through
  // the driver factory that stands for it here (#197).
  it("registers the DataGateway driver proxy for a data-gateway plugin's separate process (#197)", () => {
    expect(options.processProducts).toEqual({ [PluginCategory.DataGateway]: dataGatewayProcessProduct });
  });

  // The build writes the bundle beside the coordinator's own, and a
  // data-gateway plugin runs apart by default, so every way the coordinator
  // runs names it: without it the loader refuses to boot (#197).
  it("names the plugin child bundle its build writes beside the coordinator's own (#197)", () => {
    expect(options.separateProcess).toEqual({ childEntrypoint: path.join(__dirname, 'plugin-child.cjs') });
  });

  // Its plugins load before its gRPC server listens, and a gateway worker
  // dials it once a record says ready.
  it('marks its load records ready only once it serves (#1083)', () => {
    expect(options.readyOnceServing).toBe(true);
  });

  it.each(Object.values(PluginCategory))(
    'loads %s exactly when the coordinator is the process role that loads it (#1083)',
    (category) => {
      expect(options.loadCategories.includes(category)).toBe(roleLoading(category) === 'coordinator');
    },
  );

  it.each(Object.values(PluginCategory).filter((category) => category !== PluginCategory.DataGateway))(
    'leaves %s to the api (#1083)',
    (category) => {
      expect(roleLoading(category)).toBe('api');
    },
  );

  it("reads the plugins root from its config, which names the api's (#1083)", () => {
    expect(options.pluginsRoot).toBe('/srv/bge/plugins');
  });
});
