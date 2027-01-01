import { env } from '@bge/env';
import { registerAs } from '@nestjs/config';
import Joi from 'joi';

const DEFAULT_MEDIA_TTL_SECONDS = 300; // 5 minutes
const DEFAULT_PROBE_TIMEOUT_MS = 5000; // 5s — bounds a hung stat (unreachable NFS) so readiness fails fast
const DEFAULT_PROBE_TIMEOUT_FATAL_THRESHOLD = 3; // consecutive probe timeouts before the process self-exits
const DEFAULT_SENTINEL_FILE = '.bge-storage-sentinel';

/**
 * Per-environment fallbacks for `MEDIA_LOCAL_DISK_ROOT`. This key has no plain
 * `defaultValue`, so an environment absent from this map has no fallback at
 * all: the factory throws `MissingEnvironmentError` and the app fails to boot.
 *
 * `test` mirrors `development`: automated runs are still expected to pin an
 * explicit ephemeral root, but failing to do so is not fatal.
 *
 * `staging` is deliberately absent: a staging deployment should configure real
 * storage rather than silently inherit a temp directory.
 *
 * Exported so the environments this map covers can be asserted directly.
 */
export const MEDIA_LOCAL_DISK_ROOT_DEFAULTS: Record<string, string> = {
  production: '/var/lib/bge/media',
  development: '/tmp',
  test: '/tmp',
};

/**
 * Strategy for detecting a runtime volume unmount on `LocalDiskDriver` (a clean
 * `umount` leaves the mountpoint directory in place, so a naive `stat` can't tell
 * a live mount from a detached one). See the runtime README for the tradeoffs.
 *
 * - `auto`     — use `st_dev` only when the root is its own mount; otherwise a
 *                no-op. Best zero-config default for dedicated block volumes/PVs
 *                and local dev.
 * - `st_dev`   — always compare the root's device id against a boot baseline.
 * - `sentinel` — require an operator-provisioned marker file under the root.
 *                Robust where `st_dev` is unreliable (NFS remount, overlay, bind).
 * - `off`      — no unmount detection (today's behavior).
 */
export type MountCheckMode = 'auto' | 'st_dev' | 'sentinel' | 'off';

export interface MediaConfig {
  /**
   * Absolute base URL the streaming controller is reachable at (no trailing slash).
   */
  baseUrl: string;

  /**
   * Active storage driver slug. v1 supports 'localdisk' only.
   */
  driver: string;

  /**
   * Filesystem root for LocalDiskDriver.
   */
  localDiskRoot: string;

  /**
   * Runtime unmount-detection strategy for LocalDiskDriver. Boot-time only — the
   * baseline it captures must not change under a running process (a reloaded
   * baseline could be captured against a detached volume and silently disable the
   * guard). See {@link MountCheckMode}.
   */
  mountCheck: MountCheckMode;

  /**
   * Number of consecutive probe timeouts after which the process self-exits so
   * the orchestrator restarts it and clears the (likely exhausted) libuv
   * threadpool. `0` disables the watchdog. See the runtime README.
   */
  probeTimeoutFatalThreshold: number;

  /**
   * Upper bound (ms) on a single storage reachability probe. A probe that
   * exceeds it is treated as a retryable outage — bounds a hung `stat` on an
   * unreachable NFS mount so readiness can fail instead of blocking.
   */
  probeTimeoutMs: number;

  /**
   * Sentinel marker filename, resolved under `localDiskRoot`. Used only when
   * `mountCheck` is `sentinel`.
   */
  sentinelFile: string;

  /** Default TTL for minted signed GET URLs. Keep short — leaked URLs expire fast. */
  signedUrlTtlSeconds: number;

  /**
   * Path of the internal streaming route signed GET URLs point at.
   */
  streamPath: string;
}

export const mediaConfig = registerAs('media', () =>
  env.provideMany<MediaConfig>([
    { keyTo: 'driver', key: 'MEDIA_STORAGE_DRIVER', defaultValue: 'localdisk' },
    {
      keyTo: 'localDiskRoot',
      key: 'MEDIA_LOCAL_DISK_ROOT',
      defaultsFor: MEDIA_LOCAL_DISK_ROOT_DEFAULTS,
    },
    {
      keyTo: 'signedUrlTtlSeconds',
      key: 'MEDIA_SIGNED_URL_TTL_SECONDS',
      mutators: (v: unknown) => Number(v),
      defaultValue: DEFAULT_MEDIA_TTL_SECONDS,
    },
    // A development api: its default port and its route prefix.
    { keyTo: 'baseUrl', key: 'MEDIA_BASE_URL', defaultValue: 'http://localhost:33333/api' },
    { keyTo: 'streamPath', key: 'MEDIA_STREAM_PATH', defaultValue: '/media-stream' },
    {
      keyTo: 'mountCheck',
      key: 'MEDIA_LOCAL_DISK_MOUNT_CHECK',
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- data from outside the process; parse it through a schema (#1322)
      mutators: (v: unknown) => String(v) as MountCheckMode,
      defaultValue: 'auto',
    },
    { keyTo: 'sentinelFile', key: 'MEDIA_LOCAL_DISK_SENTINEL_FILE', defaultValue: DEFAULT_SENTINEL_FILE },
    {
      keyTo: 'probeTimeoutMs',
      key: 'MEDIA_LOCAL_DISK_PROBE_TIMEOUT_MS',
      mutators: (v: unknown) => Number(v),
      defaultValue: DEFAULT_PROBE_TIMEOUT_MS,
    },
    {
      keyTo: 'probeTimeoutFatalThreshold',
      key: 'MEDIA_LOCAL_DISK_PROBE_TIMEOUT_FATAL_THRESHOLD',
      mutators: (v: unknown) => Number(v),
      defaultValue: DEFAULT_PROBE_TIMEOUT_FATAL_THRESHOLD,
    },
  ]),
);

export const mediaConfigValidationSchema = {
  MEDIA_STORAGE_DRIVER: Joi.string()
    .valid('localdisk')
    .default('localdisk')
    .description('Where media is stored. A directory on disk, localdisk, is the only choice for now.')
    .meta({ group: 'media' }),
  // `''` is accepted, since `@bge/env` reads it as unset.
  MEDIA_LOCAL_DISK_ROOT: Joi.string()
    .allow('')
    .description(
      'The directory media is stored in, which must exist before the server starts and keep its files across restarts. The api and the worker must share it. Staging has no default and must set it.',
    )
    .meta({ group: 'media' }),
  MEDIA_SIGNED_URL_TTL_SECONDS: Joi.number()
    .integer()
    .positive()
    .default(DEFAULT_MEDIA_TTL_SECONDS)
    .description(
      'How long, in seconds, a media link works after the api signs it. Keep it short, since anyone who has the link can open it until then.',
    )
    .meta({ group: 'media' }),
  // No default: a schema's default is written into the environment and beats
  // the config's (#625). `''` is accepted, since `@bge/env` reads it as unset.
  MEDIA_BASE_URL: Joi.string()
    .uri()
    .allow('')
    .description(
      "The api's public URL followed by /api, which the media links it signs start with. The default works only for clients on the api's own machine. Under Compose, set BGE_PUBLIC_URL instead.",
    )
    .meta({ group: 'media' }),
  MEDIA_STREAM_PATH: Joi.string()
    .default('/media-stream')
    .description(
      'The path that signed media links carry after MEDIA_BASE_URL. The api serves media at the default path only, so leave it unless a reverse proxy sends another path there.',
    )
    .meta({ group: 'media' }),
  MEDIA_LOCAL_DISK_MOUNT_CHECK: Joi.string()
    .valid('auto', 'st_dev', 'sentinel', 'off')
    .default('auto')
    .description(
      "How the server notices that the media directory's volume is no longer mounted, so that it writes nothing to the empty directory left behind. st_dev compares the volume's device with the one at startup, sentinel looks for a marker file, and off doesn't check. auto uses st_dev when the directory is a volume of its own, but network storage needs sentinel.",
    )
    .meta({ group: 'media' }),
  MEDIA_LOCAL_DISK_SENTINEL_FILE: Joi.string()
    .pattern(/^[^/\\]+$/, 'bare filename (no path separators)')
    .invalid('.', '..')
    .default(DEFAULT_SENTINEL_FILE)
    .description(
      'The name of the marker file in the media directory that the sentinel mount check looks for. Create it yourself once the volume is mounted, since the server never does.',
    )
    .meta({ group: 'media' }),
  MEDIA_LOCAL_DISK_PROBE_TIMEOUT_MS: Joi.number()
    .integer()
    .positive()
    .default(DEFAULT_PROBE_TIMEOUT_MS)
    .description(
      'How long, in milliseconds, a check that the media directory can be reached may take before it counts as failed.',
    )
    .meta({ group: 'media' }),
  MEDIA_LOCAL_DISK_PROBE_TIMEOUT_FATAL_THRESHOLD: Joi.number()
    .integer()
    .min(0)
    .default(DEFAULT_PROBE_TIMEOUT_FATAL_THRESHOLD)
    .description(
      'How many checks of the media directory in a row may run out of time before the process exits, so that whatever runs it can restart it. 0 means it never exits for this.',
    )
    .meta({ group: 'media' }),
};
