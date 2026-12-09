import type { ProcessSource } from '@bge/plugin';
import {
  PluginProcess,
  SEPARATE_PROCESS_MIN_NODE_MAJOR,
  separateProcessRuntimeFault,
  singleProcessSource,
} from '@bge/plugin';
import { buildPluginChild } from '@bge/plugin/testing';
import type { DataGatewayDriverFactory } from '@boardgamesempire/gateway-driver-contract';
import { isDataGatewayDriverFactory } from '@boardgamesempire/gateway-driver-contract';
import { runDataGatewayDriverContract } from '@boardgamesempire/gateway-driver-contract-testing';
import type { PluginContext } from '@boardgamesempire/plugin-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import type { Logger } from '@nestjs/common';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { dataGatewayProcessProduct } from './data-gateway-process-product';
import { dataGatewayProductCheck } from './data-gateway-product-check';
import {
  IN_MEMORY_GATEWAY_CAPABILITIES,
  IN_MEMORY_GATEWAY_FILTERABLE_AXES,
  IN_MEMORY_GATEWAY_KNOWN,
} from './testing/in-memory-gateway-plugin.fixture';
import type { PlacedFixturePlugin } from './testing/separate-process-plugin.fixture';
import { placeInMemoryGatewayPlugin } from './testing/separate-process-plugin.fixture';

/**
 * The driver contract, run against a data-gateway plugin in a real separate
 * process (#197): the process is forked from the bundle the server ships,
 * loads the in-memory gateway plugin from an artifact directory of its own,
 * and every operation the suite calls crosses to it through the driver
 * factory the coordinator registers for such a plugin. One process serves
 * the whole run; each case builds its own driver there, as the gateway
 * registry does.
 */

const runtimeFault = separateProcessRuntimeFault(process.versions.node);
const describeOnSupportedNode = runtimeFault === null ? describe : describe.skip;

if (runtimeFault !== null) {
  // Printed, so a run below the supported major says why these didn't run.
  // Straight to stderr: Jest drops the console output of a file whose tests
  // all skip.
  process.stderr.write(
    `Skipping the separate-process DataGateway driver contract (#197): it needs Node.js ${SEPARATE_PROCESS_MIN_NODE_MAJOR} ` +
      `or later, and this is ${process.version}\n`,
  );
}

const SLUG = 'in-memory-gateway';

/** A server context with nothing behind it: the in-memory driver asks the server for nothing. */
function quietServerContext(): PluginContext {
  const log = { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() };

  return {
    pluginId: 'plg_in_memory_gateway',
    slug: SLUG,
    logger: log,
    config: { current: () => ({}), unit: async () => ({}) },
    secrets: { current: () => ({}), unit: async () => ({}) },
    events: { emit: jest.fn() },
    actor: { current: () => null },
    http: { fetch: jest.fn() },
  };
}

describeOnSupportedNode('a data-gateway plugin in a separate process (#197)', () => {
  let childEntrypoint: string | undefined;
  let placed: PlacedFixturePlugin | undefined;
  let source: ProcessSource | undefined;
  let product: unknown;

  beforeAll(async () => {
    childEntrypoint = buildPluginChild();
    placed = await placeInMemoryGatewayPlugin();

    const pluginProcess = await PluginProcess.start({
      slug: SLUG,
      pluginId: 'plg_in_memory_gateway',
      rootDir: placed.rootDir,
      entrypoint: placed.entrypoint,
      emits: [],
      serverContext: quietServerContext(),
      runAsPlugin: (_reason, work) => work(),
      childEntrypoint,
      maxOldSpaceMb: 256,
      logger: { debug: jest.fn(), error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as Logger,
    });
    source = singleProcessSource({ pluginProcess, slug: SLUG });
    product = dataGatewayProcessProduct(source);
  }, 60_000);

  afterAll(async () => {
    await source?.dispose();

    for (const dir of [childEntrypoint && path.dirname(childEntrypoint), placed?.rootDir]) {
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  /** The driver factory the coordinator registers for the plugin. */
  const driverFactory = (): DataGatewayDriverFactory => {
    if (!isDataGatewayDriverFactory(product)) {
      throw new Error('The process product is no driver factory');
    }

    return product;
  };

  // The process says what the plugin's factory built only once it has loaded
  // the plugin there.
  it('loads the plugin in its own process, whose factory built a driver factory', () => {
    expect(source?.current().productKind).toBe('function');
  });

  it('the product passes dataGatewayProductCheck', () => {
    expect(dataGatewayProductCheck(product)).toBeNull();
  });

  runDataGatewayDriverContract(
    'a DataGateway driver in a separate process (#197)',
    async () => ({
      driver: await driverFactory()(),
      capabilities: [...IN_MEMORY_GATEWAY_CAPABILITIES],
      filterableAxes: [...IN_MEMORY_GATEWAY_FILTERABLE_AXES],
      upstream: proto.Upstream.UPSTREAM_BOARDGAMEGEEK,
      knownExternalId: IN_MEMORY_GATEWAY_KNOWN.externalId,
      unknownExternalId: 'no-such-id',
      knownUsername: IN_MEMORY_GATEWAY_KNOWN.username,
      unknownUsername: 'nobody-by-this-name',
      searchQuery: IN_MEMORY_GATEWAY_KNOWN.searchQuery,
    }),
    async (ctx) => {
      await ctx.driver.dispose();
    },
  );
});
