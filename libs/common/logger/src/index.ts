export {
  buildBasePinoOptions,
  buildLastSegmentWithholder,
  buildRequestSerializer,
  normalizeRequestPath,
  resolvePinoLevel,
  type LastSegmentWithholder,
  type LogDestination,
  type RequestSerializerOptions,
} from './lib/base-pino.options';
export { bootstrapLogging, type BootstrapLoggingConfig } from './lib/bootstrap-logging';
export { describeThrown, logFailure } from './lib/log-failure';
export { LogTap, logTap, type LogLineListener } from './lib/log-tap';
export * from './lib/nest-logger';
export {
  createLoggerShutdown,
  registerLoggerShutdown,
  type LoggerShutdownFn,
  type ShutdownableApp,
} from './lib/register-logger-shutdown';
