import type { PluginFeatureState } from './plugin-feature-state.service';

/**
 * Whether a feature is off for the unit that resolved it (#67): a consent
 * decision it needs was refused (`denied`) or is not yet made (`pending`).
 * A feature waiting on a permission does nothing until someone decides, so it
 * is as off as a refused one.
 *
 * It reads `reason` alone, which is `null` exactly when the feature is active.
 * Every reason a feature can be disabled for is a consent reason, so every
 * disabled feature counts. The switch names each reason so that a new one,
 * which might not be about consent, fails to compile here until someone
 * decides whether it counts.
 */
export function isFeatureOff(feature: Pick<PluginFeatureState, 'reason'>): boolean {
  switch (feature.reason) {
    case 'denied':
    case 'pending':
      return true;
    case null:
      return false;
  }
}
