export {
  buildBasePinoOptions,
  buildLastSegmentWithholder,
  buildRequestSerializer,
  buildRouteMatcher,
  normalizeRequestPath,
  resolvePinoLevel,
  type LastSegmentWithholder,
  type LogDestination,
  type RequestSerializerOptions,
  type RouteMatcher,
} from './lib/base-pino.options';
export { bootstrapLogging, type BootstrapLoggingConfig } from './lib/bootstrap-logging';
export { describeThrown, logFailure } from './lib/log-failure';
export { LogTap, logTap, type LogLineListener } from './lib/log-tap';
export { LogsFailure } from './lib/logs-failure';
export * from './lib/nest-logger';
export { LOG_WINDOW_MS, MAX_LOGGED_ORIGIN_LENGTH, createRefusalLog, type RefusalLogOptions } from './lib/refusal-log';
export {
  createLoggerShutdown,
  registerLoggerShutdown,
  type LoggerShutdownFn,
  type ShutdownableApp,
} from './lib/register-logger-shutdown';
