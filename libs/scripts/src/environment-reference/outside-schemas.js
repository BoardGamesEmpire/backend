'use strict';
/**
 * The groups of the environment variable list, and the variables no schema
 * declares: those read before a schema could, by Compose, by a library or by
 * the development tools (#2092). Each description and limit here is written
 * from the code that reads the variable, and changes with it.
 */

const GROUPS = [
  { id: 'server', title: 'Server' },
  { id: 'compose', title: 'Docker Compose' },
  { id: 'sign-in', title: 'Sign-in' },
  { id: 'database', title: 'Database' },
  { id: 'redis', title: 'Redis' },
  { id: 'media', title: 'Media' },
  { id: 'plugins', title: 'Plugins' },
  { id: 'game-data', title: 'Game data' },
  { id: 'network', title: 'Rate limits and the operational port' },
  { id: 'monitoring', title: 'Logs, metrics and traces' },
  { id: 'security-contact', title: 'Security contact' },
];

const PROCESS_ROLES = ['api', 'worker', 'gateway worker', 'coordinator'];
const ALL_READERS = [...PROCESS_ROLES, 'BoardGameGeek gateway', 'IGDB gateway'];

/** An entry that isn't required, takes any string and has no default, unless `fields` say otherwise. */
function entry(name, group, readBy, fields) {
  return {
    name,
    group,
    readBy,
    requiredInProduction: false,
    type: 'string',
    limits: [],
    allowed: [],
    default: null,
    ...fields,
  };
}

const server = [
  entry('BGE_ROLES', 'server', PROCESS_ROLES, {
    requiredInProduction: true,
    // The keys of ROLE_APPS in apps/launcher/src/roles.ts.
    allowed: ['api', 'worker', 'gateway-fetch', 'coordinator'],
    description:
      'Which process role the BGE image runs in this container: exactly one, for now. gateway-fetch is the gateway worker.',
  }),
];

const composed = (name, fields) => entry(name, 'compose', ['compose.yaml'], fields);

const compose = [
  composed('BGE_IMAGE', {
    default: 'bge:local',
    description:
      'The image Compose runs the four process roles from. Name a published image to run it instead of one built from source: pull it, then start without --build.',
  }),
  composed('BGE_BOARDGAMEGEEK_GATEWAY_IMAGE', {
    default: 'bge-boardgamegeek-gateway:local',
    description:
      'The image Compose runs the BoardGameGeek DataGateway from. Name a published image to run it instead of one built from source.',
  }),
  composed('BGE_IGDB_GATEWAY_IMAGE', {
    default: 'bge-igdb-gateway:local',
    description:
      'The image Compose runs the IGDB DataGateway from. Name a published image to run it instead of one built from source.',
  }),
  composed('BGE_BUILD_VERSION', {
    limits: ['a version such as 0.5.0'],
    description:
      'The server version that images built from source report and are labelled with. Left out, they call themselves a dev build. Set it on the command line, not in a .env file, where it would go on naming that version after the next checkout.',
  }),
  composed('BGE_PUBLIC_URL', {
    limits: ['a URL'],
    default: 'http://localhost:33333',
    description:
      'The URL clients reach the server at, without a trailing slash. The api trusts it for sign-in and builds the media links it signs from it. Set it whenever clients use another URL, such as after changing BGE_PORT.',
  }),
  composed('BGE_BIND_ADDRESS', {
    limits: ['an IP address'],
    default: '127.0.0.1',
    description:
      "The host's address that the api's port is published on. The default keeps a new server off the network, since the first person to sign up becomes its Owner. After that, 0.0.0.0 opens it on every IPv4 interface.",
  }),
  composed('BGE_PORT', {
    type: 'number',
    limits: ['a port number, 1 to 65535'],
    default: '33333',
    description:
      "The host's port that the api is published on. If clients reach the server at this port, set BGE_PUBLIC_URL to match.",
  }),
];

// `<ID>` stands for one of the ids in OIDC_PROVIDERS. `readOidcProviders` reads
// these, and asks for the first four of every listed provider.
const provider = (suffix, fields) => entry(`OIDC_<ID>_${suffix}`, 'sign-in', ['api'], fields);

const signIn = [
  provider('DISCOVERY_URL', {
    limits: ['a URL starting with http or https'],
    description:
      "The URL of a sign-in provider's discovery document. Every provider listed in OIDC_PROVIDERS needs it, with its client ID, client secret and display name. <ID> is the provider's id in upper case, with hyphens turned into underscores.",
  }),
  provider('CLIENT_ID', {
    description:
      'The client ID the sign-in provider gave this server. Every provider listed in OIDC_PROVIDERS needs it.',
  }),
  provider('CLIENT_SECRET', {
    secret: true,
    description:
      'The client secret the sign-in provider gave this server. Every provider listed in OIDC_PROVIDERS needs it.',
  }),
  provider('DISPLAY_NAME', {
    description: "The sign-in provider's label, which clients show. Every provider listed in OIDC_PROVIDERS needs it.",
  }),
  provider('ALLOW_UNVERIFIED_EMAIL', {
    type: 'boolean',
    default: 'false',
    description:
      "Whether users may sign up or link this sign-in provider when it doesn't confirm their email address. Turn it on only for a provider you trust to check addresses.",
  }),
];

const database = [
  // `databasePoolConfig` passes these on ahead of its own time zone option.
  entry('PGOPTIONS', 'database', PROCESS_ROLES, {
    description:
      "Options that Postgres starts each database session in the server's connection pools with, such as -c statement_timeout=5000. Ignored when DATABASE_URL has an options parameter of its own. The time zone stays UTC, whatever either one says.",
  }),
];

const monitored = (name, fields) => entry(name, 'monitoring', PROCESS_ROLES, fields);

const logging = [
  entry('LOG_LEVEL', 'monitoring', ALL_READERS, {
    allowed: ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'],
    default: 'info',
    developmentDefault: 'debug',
    description: 'The least severe level written to the server log. silent writes nothing.',
  }),
];

// Read by `@bge/otel` or the OpenTelemetry SDK under it, which the
// DataGateways don't start.
const telemetry = [
  monitored('OTEL_EXPORTER_OTLP_ENDPOINT', {
    description:
      'The URL of the OpenTelemetry collector that traces and log lines are sent to, and metrics when OTEL_METRICS_EXPORTER is otlp. Left unset, no traces or log lines are sent.',
  }),
  monitored('OTEL_EXPORTER_OTLP_PROTOCOL', {
    allowed: ['grpc', 'http/protobuf'],
    default: 'http/protobuf',
    description:
      'Whether the collector is reached over gRPC or over HTTP. Over HTTP, traces and metrics are sent as JSON and log lines as protobuf.',
  }),
  monitored('OTEL_EXPORTER_OTLP_HEADERS', {
    secret: true,
    description:
      'Headers sent with every request to the collector, such as the key a hosted one asks for, as comma-separated name=value pairs. Inside a value, write a comma as %2C, a semicolon as %3B and a percent sign as %25.',
  }),
  monitored('OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', {
    description:
      'Where metrics are sent, in place of OTEL_EXPORTER_OTLP_ENDPOINT, when OTEL_METRICS_EXPORTER is otlp. Over HTTP it is used as written, so include the path, such as /v1/metrics.',
  }),
  monitored('OTEL_METRICS_EXPORTER', {
    allowed: ['otlp', 'none'],
    default: 'none',
    description:
      'Set to otlp to send metrics. Set an OTLP endpoint with it, or the server tries to send them to a collector on its own machine.',
  }),
  monitored('OTEL_LOGS_EXPORTER', {
    allowed: ['none', 'otlp', 'console'],
    default: 'none',
    description:
      'Leave it unset. Log lines reach the collector whenever OTEL_EXPORTER_OTLP_ENDPOINT is set, whatever this says.',
  }),
  monitored('OTEL_RESOURCE_ATTRIBUTES', {
    description:
      'Extra attributes added to everything sent to the collector, as comma-separated key=value pairs, such as to tell two servers apart.',
  }),
  monitored('OTEL_TRACES_SAMPLER', {
    allowed: [
      'always_on',
      'always_off',
      'traceidratio',
      'parentbased_always_on',
      'parentbased_always_off',
      'parentbased_traceidratio',
    ],
    default: 'parentbased_always_on',
    description:
      'Which traces are recorded and sent. The parentbased choices follow the decision a request arrives with, and the traceidratio ones keep the share that OTEL_TRACES_SAMPLER_ARG names.',
  }),
  monitored('OTEL_TRACES_SAMPLER_ARG', {
    type: 'number',
    limits: ['at least 0', 'at most 1'],
    default: '1',
    description:
      'The share of traces the traceidratio samplers keep, where 1 is all of them. Other samplers ignore it.',
  }),
  monitored('OTEL_SDK_DISABLED', {
    type: 'boolean',
    default: 'false',
    description:
      'Set to true to send no traces or metrics. Log lines still reach the collector while OTEL_EXPORTER_OTLP_ENDPOINT is set.',
  }),
  monitored('OTEL_LOG_LEVEL', {
    allowed: ['none', 'error', 'warn', 'info', 'debug', 'verbose', 'all'],
    default: 'info',
    description:
      'How much OpenTelemetry writes to the server log about its own work. An unknown value counts as info, and LOG_LEVEL still applies to these lines.',
  }),
  monitored('OTEL_BSP_EXPORT_TIMEOUT', {
    type: 'number',
    limits: ['more than 0'],
    default: '30000',
    description: 'How long, in milliseconds, sending one batch of spans may take before it is given up.',
  }),
  monitored('OTEL_BSP_MAX_EXPORT_BATCH_SIZE', {
    type: 'number',
    limits: ['more than 0'],
    default: '512',
    description: 'The most spans sent in one batch. A value above OTEL_BSP_MAX_QUEUE_SIZE is lowered to it.',
  }),
  monitored('OTEL_BSP_MAX_QUEUE_SIZE', {
    type: 'number',
    limits: ['more than 0'],
    default: '2048',
    description: 'The most spans that wait to be sent. Spans past it are dropped.',
  }),
  monitored('OTEL_BSP_SCHEDULE_DELAY', {
    type: 'number',
    limits: ['more than 0'],
    default: '5000',
    description: 'How long, in milliseconds, spans are gathered before a batch is sent.',
  }),
  monitored('OTEL_METRIC_EXPORT_INTERVAL', {
    type: 'number',
    limits: ['at least 1', 'at most 2147483647'],
    default: '60000',
    description:
      'How often, in milliseconds, metrics are sent and the job queues are counted for them. A value outside the limits is ignored with a warning.',
  }),
  monitored('OTEL_METRIC_EXPORT_TIMEOUT', {
    type: 'number',
    limits: ['at least 1', 'at most 2147483647'],
    default: '30000',
    description:
      'How long, in milliseconds, sending metrics may take. A value longer than OTEL_METRIC_EXPORT_INTERVAL is cut to the interval.',
  }),
];

const development = (name, fields) =>
  entry(name, 'database', ['development tools'], { developmentOnly: true, ...fields });

const developmentTools = [
  development('CHECKPOINT_DISABLE', {
    description: "Set to 1 to stop Prisma's development tools sending telemetry.",
  }),
  development('SHADOW_DATABASE_URL', {
    secret: true,
    description:
      'The scratch database that the migration commands replay migrations into. They empty it on every run, so give it an empty database of its own.',
  }),
];

const OUTSIDE_SCHEMAS = [...server, ...compose, ...signIn, ...database, ...logging, ...telemetry, ...developmentTools];

module.exports = { GROUPS, OUTSIDE_SCHEMAS };
