import { getActorSnapshotFromCls } from '@bge/actor-context';
import type { ExecutionContext } from '@nestjs/common';
import { hours } from '@nestjs/throttler';
import {
  createUserThrottler,
  DEFAULT_THROTTLER_NAME,
  getUserTracker,
  PER_USER_THROTTLE_KEY,
  skipUserThrottle,
  USER_THROTTLER_NAME,
  UserAndIpThrottle,
} from './tiered-throttle';

// Keep the real `actorUserId` (pure); stub only the CLS reader.
jest.mock('@bge/actor-context', () => ({
  ...jest.requireActual('@bge/actor-context'),
  getActorSnapshotFromCls: jest.fn(),
}));

const snapshot = getActorSnapshotFromCls as jest.MockedFunction<typeof getActorSnapshotFromCls>;

/** A handler function carrying (or not) the per-user opt-in metadata. */
function handlerWithOptIn(optedIn: boolean): () => void {
  const handler = (): void => undefined;

  if (optedIn) {
    Reflect.defineMetadata(PER_USER_THROTTLE_KEY, true, handler);
  }

  return handler;
}

function contextFor(handler: () => void): ExecutionContext {
  class DummyController {}

  return {
    getHandler: () => handler,
    getClass: () => DummyController,
  } as unknown as ExecutionContext;
}

afterEach(() => jest.clearAllMocks());

describe('getUserTracker', () => {
  it('tracks by the authenticated user id from CLS', () => {
    snapshot.mockReturnValue({ actor: { kind: 'user', userId: 'user-9' } });

    expect(getUserTracker({}, contextFor(handlerWithOptIn(true)))).toBe('user-9');
  });

  it('resolves the api-key owner id', () => {
    snapshot.mockReturnValue({ actor: { kind: 'apiKey', apiKeyId: 'key-1', userId: 'owner-3' } });

    expect(getUserTracker({}, contextFor(handlerWithOptIn(true)))).toBe('owner-3');
  });

  it('falls back to an empty tracker when no actor is present', () => {
    snapshot.mockReturnValue({});

    expect(getUserTracker({}, contextFor(handlerWithOptIn(true)))).toBe('');
  });
});

describe('skipUserThrottle', () => {
  it('skips routes that did not opt in', () => {
    snapshot.mockReturnValue({ actor: { kind: 'user', userId: 'user-9' } });

    expect(skipUserThrottle(contextFor(handlerWithOptIn(false)))).toBe(true);
  });

  it('applies to opted-in routes with an authenticated user', () => {
    snapshot.mockReturnValue({ actor: { kind: 'user', userId: 'user-9' } });

    expect(skipUserThrottle(contextFor(handlerWithOptIn(true)))).toBe(false);
  });

  it('skips opted-in routes when no user is present (IP tier + ActorAuthGuard handle it)', () => {
    snapshot.mockReturnValue({});

    expect(skipUserThrottle(contextFor(handlerWithOptIn(true)))).toBe(true);
  });

  it('skips opted-in routes for actors that carry no user id (e.g. system)', () => {
    snapshot.mockReturnValue({ actor: { kind: 'system', reason: 'scheduled-sweep' } });

    expect(skipUserThrottle(contextFor(handlerWithOptIn(true)))).toBe(true);
  });
});

describe('createUserThrottler', () => {
  it('registers under the shared user-throttler name with the CLS tracker and skip guard', () => {
    const throttler = createUserThrottler(hours(1));

    expect(throttler.name).toBe(USER_THROTTLER_NAME);
    expect(throttler.ttl).toBe(3_600_000);
    expect(throttler.getTracker).toBe(getUserTracker);
    expect(throttler.skipIf).toBe(skipUserThrottle);
    // Sentinel limit — never enforced (skipped off-route, overridden on-route).
    expect(throttler.limit).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('UserAndIpThrottle', () => {
  // `@Throttle` stores each tier's options under `'THROTTLER:TTL' + name`.
  // That constant is internal to `@nestjs/throttler` (not re-exported from its
  // index), so it is spelled out here rather than imported. If a future version
  // changes it, these specs fail loudly — which is the outcome we want, since
  // the decorator's forwarding would then need re-verifying anyway.
  const throttlerTtl = (name: string, handler: object): unknown => Reflect.getMetadata(`THROTTLER:TTL${name}`, handler);
  const throttlerLimit = (name: string, handler: object): unknown =>
    Reflect.getMetadata(`THROTTLER:LIMIT${name}`, handler);
  const throttlerBlockDuration = (name: string, handler: object): unknown =>
    Reflect.getMetadata(`THROTTLER:BLOCK_DURATION${name}`, handler);

  const USER_LIMIT = 30;
  const IP_LIMIT = 100;
  const TTL_MS = hours(1);

  class Target {
    @UserAndIpThrottle({ userLimit: USER_LIMIT, ipLimit: IP_LIMIT, ttlMs: TTL_MS })
    handle(): void {
      return undefined;
    }
  }

  it('marks the route as opted into the per-user tier', () => {
    expect(Reflect.getMetadata(PER_USER_THROTTLE_KEY, Target.prototype.handle)).toBe(true);
  });

  it('forwards the window to both tiers untouched, in milliseconds', () => {
    // A window in seconds, forwarded into this milliseconds field, is a limit
    // nothing can reach (#293).
    expect(throttlerTtl(USER_THROTTLER_NAME, Target.prototype.handle)).toBe(3_600_000);
    expect(throttlerTtl(DEFAULT_THROTTLER_NAME, Target.prototype.handle)).toBe(3_600_000);
  });

  it('keeps the two tiers independent in their limits', () => {
    expect(throttlerLimit(USER_THROTTLER_NAME, Target.prototype.handle)).toBe(USER_LIMIT);
    expect(throttlerLimit(DEFAULT_THROTTLER_NAME, Target.prototype.handle)).toBe(IP_LIMIT);
  });

  it('carries blockDuration on both tiers, matched to the window it overrode', () => {
    // Not decoration (#342). The guard resolves
    // `routeOrClass || namedThrottler.blockDuration || ttl`, and the named
    // throttlers now set `blockDuration` to the GLOBAL window. A route that
    // overrides `ttl` to an hour and leaves `blockDuration` off would therefore
    // block for the global minute under an hour-long window — which does not
    // widen the limit under our storage, but does make `Retry-After` promise a
    // return the hit key will refuse.
    //
    // Asserted equal to the route's own ttl, so the pair cannot drift apart.
    expect(throttlerBlockDuration(USER_THROTTLER_NAME, Target.prototype.handle)).toBe(TTL_MS);
    expect(throttlerBlockDuration(DEFAULT_THROTTLER_NAME, Target.prototype.handle)).toBe(TTL_MS);
  });
});
