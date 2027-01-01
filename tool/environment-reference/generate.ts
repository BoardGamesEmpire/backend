/**
 * Writes the environment variable list, `site/src/data/environment.json`, from
 * the schemas and configs the apps run with (#2092). With `--check` it writes
 * nothing, and fails when the committed list is out of date.
 *
 * It lives here because it loads code from `apps/`, which a library may not.
 * No project lints or tests this directory, so what the list says is decided
 * in `libs/scripts/src/environment-reference`, and only the checks that need
 * what is loaded here are made here.
 */
import type { EnvManyOptions } from '@status/envirator';
// Static, unlike the app code's imports: `import()` would load the package's
// other build, whose class the configs' errors aren't instances of.
import { MissingEnvironmentError } from '@status/envirator';
import type { ObjectSchema } from 'joi';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const ROOT = resolve(__dirname, '../..');
const LIST = 'site/src/data/environment.json';

/** Read without `env.provideMany`: by `@bge/env` itself, and by `readOidcProviders`. */
const READ_OUTSIDE_CONFIGS = ['NODE_ENV', 'OIDC_PROVIDERS'];

/** One process that reads variables, by the name the list gives it. */
interface Reader {
  configs: (() => unknown)[];

  /** The custom rules on its whole schemas, by name, that a variable's description states. */
  describedRules?: string[];

  name: string;
  schemas: ObjectSchema[];

  /**
   * Variables its configs and schemas hold that do nothing there, so the list
   * doesn't name it for them. It still validates them at boot, so a value that
   * doesn't pass stops it.
   */
  unused?: string[];
}

interface Source {
  /** What two of its configs disagree on. */
  conflicts: string[];

  definitions: Record<string, EnvManyOptions>;
  describedRules: string[];
  descriptions: object[];
  keys: Record<string, object>;
  missing: string[];
  reader: string;
}

/**
 * The processes are named here, not searched for, so that the stub gateway
 * stays out. A config a module loads with `forFeature` is in no app's
 * `configuration`, so each is imported from its own file.
 */
async function loadReaders(): Promise<Reader[]> {
  const [api, worker, gatewayWorker, coordinator, boardGameGeek, igdb] = await Promise.all([
    import('../../apps/api/src/app/configuration'),
    import('../../apps/worker/src/app/configuration'),
    import('../../apps/gateway-worker/src/app/configuration'),
    import('../../apps/gateway-coordinator/src/app/configuration'),
    import('../../apps/boardgamegeek-gateway/src/app/configuration'),
    import('../../apps/igdb-gateway/src/app/configuration'),
  ]);
  const [auth, health, prometheus, bgeIdentity, securityTxt, coordinatorClient, igdbConfig] = await Promise.all([
    import('../../libs/api/auth/src/lib/configuration/auth.config'),
    import('../../libs/common/health/src/lib/configuration/health.config'),
    import('../../libs/common/metrics/src/lib/configuration/prometheus.config'),
    import('../../libs/api/well-known/src/lib/configuration/bge-identity.config'),
    import('../../libs/api/well-known/src/lib/configuration/security-txt.config'),
    import('../../libs/api/gateway-coordinator-client/src/lib/configuration/coordinator.config'),
    import('../../apps/igdb-gateway/src/app/igdb/configuration/igdb.config'),
  ]);
  const { databaseConfig, databaseConfigValidationSchema } =
    await import('../../libs/database/src/lib/configuration/database.config');
  const { default: Joi } = await import('joi');
  const databaseSchema = Joi.object(databaseConfigValidationSchema);

  // Only the api applies migrations.
  const migrations = ['DATABASE_MIGRATION_URL'];
  // Only the api signs media links.
  const mediaLinks = ['MEDIA_BASE_URL', 'MEDIA_SIGNED_URL_TTL_SECONDS', 'MEDIA_STREAM_PATH'];
  // Only the coordinator runs plugins in processes of their own.
  const pluginProcesses = ['PLUGIN_PROCESS_MAX_OLD_SPACE_MB'];

  return [
    {
      name: 'api',
      schemas: [api.configurationValidationSchema, databaseSchema],
      configs: [
        ...Object.values(api.configuration),
        auth.default,
        health.default,
        prometheus.default,
        bgeIdentity.default,
        securityTxt.default,
        coordinatorClient.default,
        databaseConfig,
      ],
      describedRules: ['OPERATIONAL_PORT must differ from PORT'],
      unused: pluginProcesses,
    },
    {
      name: 'worker',
      schemas: [worker.configurationValidationSchema, databaseSchema],
      configs: [...Object.values(worker.configuration), databaseConfig],
      unused: [...migrations, ...mediaLinks],
    },
    {
      name: 'gateway worker',
      schemas: [gatewayWorker.configurationValidationSchema, databaseSchema],
      configs: [...Object.values(gatewayWorker.configuration), coordinatorClient.default, databaseConfig],
      unused: migrations,
    },
    {
      name: 'coordinator',
      schemas: [coordinator.configurationValidationSchema, databaseSchema],
      configs: [...Object.values(coordinator.configuration), databaseConfig],
      unused: migrations,
    },
    {
      name: 'BoardGameGeek gateway',
      schemas: [boardGameGeek.configurationValidationSchema],
      configs: Object.values(boardGameGeek.configuration),
    },
    {
      name: 'IGDB gateway',
      schemas: [igdb.configurationValidationSchema],
      configs: [...Object.values(igdb.configuration), igdbConfig.default],
    },
  ];
}

function defaultsOf({ defaultValue, defaultsFor }: EnvManyOptions): unknown[] {
  return [defaultValue, defaultsFor];
}

/** Runs a reader's configs, and records what they ask `env.provideMany` for. */
async function readSource({ name, schemas, configs, describedRules = [], unused = [] }: Reader): Promise<Source> {
  const { env } = await import('@bge/env');
  const provideMany = env.provideMany.bind(env);
  const descriptions = schemas.map((schema) => schema.describe());
  const source: Source = {
    reader: name,
    conflicts: [],
    describedRules,
    descriptions,
    keys: Object.assign({}, ...descriptions.map(({ keys }) => keys)),
    definitions: {},
    missing: [],
  };

  env.provideMany = (variables, shape) => {
    for (const variable of variables) {
      const definition = typeof variable === 'string' ? { key: variable } : variable;
      const earlier = source.definitions[definition.key];
      if (earlier && !isDeepStrictEqual(defaultsOf(earlier), defaultsOf(definition))) {
        source.conflicts.push(`${definition.key}: two of ${name}'s configs give it different defaults`);
      }

      source.definitions[definition.key] = definition;
    }

    return provideMany(variables, shape);
  };

  for (const config of configs) {
    try {
      config();
    } catch (error) {
      if (!(error instanceof MissingEnvironmentError)) {
        throw error;
      }

      source.missing.push(...error.keys);
    }
  }

  env.provideMany = provideMany;

  for (const variable of unused) {
    delete source.keys[variable];
    delete source.definitions[variable];
  }

  return source;
}

/** A variable no config reads does nothing, or its config is missing from `loadReaders`. */
function unreadProblems({ reader, keys, definitions }: Source): string[] {
  return Object.keys(keys)
    .filter((name) => !Object.hasOwn(definitions, name) && !READ_OUTSIDE_CONFIGS.includes(name))
    .map((name) => `${name}: is in ${reader}'s schema but no config the script runs reads it`);
}

async function main(): Promise<void> {
  // Replaced before the app code loads, so that no shell or `.env` file changes
  // the list, and nothing logs or sends telemetry.
  process.env = { PATH: process.env['PATH'], NODE_ENV: 'production', OTEL_SDK_DISABLED: 'true', LOG_LEVEL: 'silent' };

  const { buildReference } = await import('../../libs/scripts/src/environment-reference/reference.js');
  const { unlistedNames } = await import('../../libs/scripts/src/environment-reference/names.js');
  const { GROUPS, OUTSIDE_SCHEMAS } = await import('../../libs/scripts/src/environment-reference/outside-schemas.js');
  const { ROLE_APPS } = await import('../../apps/launcher/src/roles');

  const sources: Source[] = [];
  for (const reader of await loadReaders()) {
    sources.push(await readSource(reader));
  }

  // Every process reads it through `@bge/env`, whether or not its schema does.
  const nodeEnv = sources.find(({ reader }) => reader === 'api')?.keys['NODE_ENV'];
  if (nodeEnv) {
    for (const { keys } of sources) {
      keys['NODE_ENV'] ??= nodeEnv;
    }
  }

  const { reference, problems } = buildReference({ groups: GROUPS, sources, outside: OUTSIDE_SCHEMAS });
  problems.push(...sources.flatMap(({ conflicts }) => conflicts), ...sources.flatMap(unreadProblems));

  const roles = OUTSIDE_SCHEMAS.find(({ name }) => name === 'BGE_ROLES')?.allowed ?? [];
  if (!isDeepStrictEqual([...roles].sort(), Object.keys(ROLE_APPS).sort())) {
    problems.push("BGE_ROLES: the values allowed in outside-schemas.js differ from the launcher's ROLE_APPS");
  }

  problems.push(
    ...unlistedNames({
      envExample: await readFile(join(ROOT, '.env.example'), 'utf8'),
      compose: await readFile(join(ROOT, 'compose.yaml'), 'utf8'),
      listed: [...sources.flatMap(({ keys }) => Object.keys(keys)), ...OUTSIDE_SCHEMAS.map(({ name }) => name)],
    }),
  );

  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
    return;
  }

  const path = join(ROOT, LIST);
  const list = `${JSON.stringify(reference, null, 2)}\n`;

  if (!process.argv.includes('--check')) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, list);
    return;
  }

  const committed = await readFile(path, 'utf8').catch(() => undefined);
  if (committed !== list) {
    console.error(`${LIST} is out of date. Run: npm run env:reference`);
    process.exitCode = 1;
  }
}

void main();
