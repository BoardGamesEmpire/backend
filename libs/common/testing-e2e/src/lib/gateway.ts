import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { afterAll, beforeAll } from '@jest/globals';
import type { ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { E2E_VERBOSE_VAR, launchOnFreePort, requireBundle, stopChild, WORKSPACE_ROOT } from './child-process.js';

/**
 * Launches a DataGateway's built bundle and hands out a gRPC client for it,
 * shared by the gateway e2e apps. Everything here speaks the gateway's published proto over
 * a real channel; nothing imports gateway code.
 *
 * Shipped as `@bge/testing-e2e/gateway`, not from the package root: Jest
 * loads modules afresh for each spec file, and the `api-e2e` specs that import
 * the root have no use for the gRPC stack.
 */

const GATEWAY_HOST = '127.0.0.1';

const gatewayAddress = (port: number): string => `${GATEWAY_HOST}:${port}`;

/**
 * The `NODE_ENV` a gateway child runs under, the value CI runs the suites
 * with. Pinned rather than inherited, because `@bge/env` keys its
 * `defaultsFor` maps on it and a developer's shell may hold anything.
 */
export const GATEWAY_NODE_ENV = 'test';

const READINESS_TIMEOUT_MS = 30_000;
const READINESS_POLL_MS = 250;
const CALL_DEADLINE_MS = 5_000;

/** Covers every port {@link launchOnFreePort} may try, each up to its readiness timeout. */
const LAUNCH_HOOK_TIMEOUT_MS = 120_000;

/** Covers {@link stopChild}'s SIGTERM grace and its SIGKILL fallback. */
const STOP_HOOK_TIMEOUT_MS = 30_000;

const GATEWAY_PROTO = path.join('bge', 'gateway', 'v1', 'gateway.proto');

export interface GatewayLaunch {
  /** The gateway's directory under `apps/`, which is also its Nx project name without the scope. */
  readonly app: string;

  /**
   * The child's environment, read when the launch starts, so it can name
   * something an earlier `beforeAll` started. The bind address and `NODE_ENV`
   * are added to it.
   */
  env(): NodeJS.ProcessEnv;

  /** The variables the gateway's address config reads its host and port from. */
  readonly hostEnv: string;

  /** How the gateway is named in log lines and failure messages. */
  readonly label: string;

  readonly portEnv: string;
}

interface LaunchedGateway {
  /** `host:port`, ready for {@link connectGateway}. */
  readonly address: string;

  readonly child: ChildProcess;
}

/** Ping's reply as the client decodes it: int64 as a decimal string. */
export interface GatewayPingReply {
  readonly correlationId: string;
  readonly gatewayName: string;
  readonly gatewayVersion: string;
  readonly timestampMs: string;
}

/** Describe's reply as the client decodes it: enums by name, an unset message as null. */
export interface GatewayDescribeReply {
  readonly capabilities: readonly string[];
  readonly contentFormat: string;
  readonly correlationId: string;

  readonly coverage: {
    readonly contentTypes: readonly string[];
    readonly gameTypes: readonly string[];
    readonly platformTypes: readonly string[];
  } | null;

  readonly filterableAxes: readonly string[];

  readonly languageCodeFormats: {
    readonly acceptedRequestFormats: readonly string[];
    readonly passthroughSearchLanguage: boolean;
    readonly responseFormat: string;
  } | null;

  readonly upstream: string;
}

export interface GatewayLanguage {
  readonly format: string;
  readonly ietfTag?: string;
  readonly iso6391?: string;
  readonly iso6393?: string;
  readonly name?: string;
  readonly nativeName?: string;
  readonly value: string;
}

export interface GatewayLanguagesReply {
  readonly correlationId: string;
  readonly languages: readonly GatewayLanguage[];
}

export interface GatewayPlatform {
  readonly abbreviation?: string;
  readonly externalId: string;
  readonly name: string;
  readonly platformType: string;
}

export interface GatewayPlatformsReply {
  readonly correlationId: string;
  readonly platforms: readonly GatewayPlatform[];
}

/** A category or mechanic as a DataGateway lists it. */
export interface GatewayNamedEntry {
  readonly externalId: string;
  readonly name: string;
}

export interface GatewayCategoriesReply {
  readonly categories: readonly GatewayNamedEntry[];
  readonly correlationId: string;
}

export interface GatewayMechanicsReply {
  readonly correlationId: string;
  readonly mechanics: readonly GatewayNamedEntry[];
}

export interface GatewayHealthReply {
  readonly status: string;
}

/**
 * The gateway's unary RPCs. Each answers without calling the gateway's
 * upstream, except IGDB's lists of platforms and categories, which ask IGDB
 * (#718).
 */
export interface GatewayClient {
  check(): Promise<GatewayHealthReply>;
  close(): void;
  describe(correlationId: string): Promise<GatewayDescribeReply>;
  listCategories(correlationId: string): Promise<GatewayCategoriesReply>;
  listLanguages(correlationId: string): Promise<GatewayLanguagesReply>;
  listMechanics(correlationId: string): Promise<GatewayMechanicsReply>;
  listPlatforms(correlationId: string): Promise<GatewayPlatformsReply>;
  ping(correlationId: string): Promise<GatewayPingReply>;
}

type UnaryMethod = (
  request: object,
  options: grpc.CallOptions,
  callback: (error: grpc.ServiceError | null, response: unknown) => void,
) => grpc.ClientUnaryCall;

const gatewayDist = (app: string): string => path.join(WORKSPACE_ROOT, 'apps', app, 'dist');

const serviceConstructors = new Map<string, grpc.ServiceClientConstructor>();

/**
 * The `GatewayService` client constructor, loaded from the proto tree the
 * gateway's bundle serves (`dist/proto`, copied there at build), so client
 * and server read the same definition.
 */
function gatewayService(app: string): grpc.ServiceClientConstructor {
  const cached = serviceConstructors.get(app);
  if (cached) {
    return cached;
  }

  const definition = protoLoader.loadSync(GATEWAY_PROTO, {
    includeDirs: [path.join(gatewayDist(app), 'proto')],
    longs: String,
    enums: String,
    defaults: true,
    arrays: true,
  });

  const loaded = grpc.loadPackageDefinition(definition) as unknown as {
    readonly bge: { readonly gateway: { readonly v1: { readonly GatewayService: grpc.ServiceClientConstructor } } };
  };

  const constructor = loaded.bge.gateway.v1.GatewayService;
  serviceConstructors.set(app, constructor);

  return constructor;
}

/** A plaintext client for the gateway built from `app`, listening at `address`. */
function connectGateway(app: string, address: string): GatewayClient {
  const GatewayService = gatewayService(app);
  const client = new GatewayService(address, grpc.credentials.createInsecure());

  const call = <T>(method: string, request: object): Promise<T> =>
    new Promise((resolve, reject) => {
      const unary = client[method] as UnaryMethod;
      unary.call(client, request, { deadline: Date.now() + CALL_DEADLINE_MS }, (error, response) =>
        error ? reject(error) : resolve(response as T),
      );
    });

  return {
    ping: (correlationId) => call('Ping', { correlationId }),
    check: () => call('Check', { service: '' }),
    describe: (correlationId) => call('Describe', { correlationId }),
    listLanguages: (correlationId) => call('ListLanguages', { correlationId }),
    listPlatforms: (correlationId) => call('ListPlatforms', { correlationId }),
    listCategories: (correlationId) => call('ListCategories', { correlationId }),
    listMechanics: (correlationId) => call('ListMechanics', { correlationId }),
    close: () => client.close(),
  };
}

/**
 * True once the gateway answers `Check` with SERVING. A fresh client per probe,
 * so a channel left backing off by the probes before the server listened
 * cannot delay the one after.
 */
async function isServing(app: string, address: string): Promise<boolean> {
  const client = connectGateway(app, address);

  try {
    return (await client.check()).status === 'SERVING';
  } catch {
    // Not listening yet — keep polling.
    return false;
  } finally {
    client.close();
  }
}

/**
 * Launches a gateway's built bundle (`apps/<app>/dist/main.js`, from its
 * `build` target) on a free port, and resolves once it answers `Check` with
 * SERVING over gRPC.
 */
async function launchGateway(launch: GatewayLaunch): Promise<LaunchedGateway> {
  const { app, label, hostEnv, portEnv } = launch;

  const bundle = path.join(gatewayDist(app), 'main.js');
  requireBundle(label, bundle, `@boardgamesempire/${app}:build`);

  const env = launch.env();
  const { child, port } = await launchOnFreePort((port) => {
    const address = gatewayAddress(port);
    console.log(`[e2e] launching ${label} (${bundle}) on ${address}...`);

    return {
      label,
      bundle,
      env: { ...env, [hostEnv]: GATEWAY_HOST, [portEnv]: String(port), NODE_ENV: GATEWAY_NODE_ENV },
      verbose: env[E2E_VERBOSE_VAR] === 'true',
      isReady: () => isServing(app, address),
      timeoutMs: READINESS_TIMEOUT_MS,
      pollMs: READINESS_POLL_MS,
    };
  });

  return { child, address: gatewayAddress(port) };
}

/**
 * Runs a gateway for the spec file that calls it: launched in `beforeAll`,
 * stopped in `afterAll`. The returned function hands out a client connected
 * to it.
 *
 * Per file, from the spec, rather than once from global setup: Jest loads
 * global setup with Node's resolver, which cannot reach this module (see
 * `child-process.ts`). The cost is one gateway boot per file. As with
 * `useWorker` in `api-e2e`, there is no exit-hook fallback: a Jest process
 * that dies without running `afterAll` can orphan the gateway.
 */
export function useGateway(launch: GatewayLaunch): () => GatewayClient {
  let starting: Promise<LaunchedGateway> | undefined;
  let client: GatewayClient | undefined;

  beforeAll(async () => {
    starting = launchGateway(launch);
    const gateway = await starting;
    client = connectGateway(launch.app, gateway.address);
  }, LAUNCH_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    client?.close();
    client = undefined;

    const pending = starting;
    starting = undefined;

    // A launch that failed has already stopped its child, and `beforeAll`
    // reported why.
    const launched = await pending?.catch(() => undefined);
    await stopChild(launched?.child);
  }, STOP_HOOK_TIMEOUT_MS);

  return () => {
    if (client === undefined) {
      throw new Error(`The ${launch.label} is not running — useGateway() starts it in beforeAll`);
    }

    return client;
  };
}
