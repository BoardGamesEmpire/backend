import { BGE_VERSION } from './generated/bge-version';

/** What the workspace carries until its first release (#601). It means "unknown", so nobody is shown it. */
const UNRELEASED_VERSION = '0.0.0';

/**
 * The server version to show or record, or undefined when this build comes
 * from before the first release and so has none to report (#2018).
 *
 * Something that needs a string whatever the build, such as telemetry or
 * Ping, reports `BGE_VERSION` itself instead, `0.0.0` included.
 */
export function serverVersion(stamped: string = BGE_VERSION): string | undefined {
  return stamped === UNRELEASED_VERSION ? undefined : stamped;
}
