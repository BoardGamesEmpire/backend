import type { PluginUnitDormancy } from '@bge/database';
import type { PluginConsentStanding } from '../consent/plugin-consent-standing.types';

/**
 * The five stable codes a client receives for a plugin's state at one
 * consent unit (#1149). Each is worked out when read, never stored, so a
 * client can announce or rephrase it without parsing text.
 */
export const PLUGIN_UNIT_STATE_CODES = ['off', 'on', 'review_pending', 'needs_configuration', 'unavailable'] as const;

export type PluginUnitStateCode = (typeof PLUGIN_UNIT_STATE_CODES)[number];

/**
 * The state code a dormancy reads as: the same word (#1151). The dormancy
 * codes live in `@bge/database`, which cannot import the runtime, so this
 * mapping is typed to fail to compile when a dormancy code is not also a
 * state code: each value must be its own key and a state code at once.
 */
const STATE_OF_DORMANCY: { readonly [D in PluginUnitDormancy]: D & PluginUnitStateCode } = {
  unavailable: 'unavailable',
  needs_configuration: 'needs_configuration',
};

/**
 * Precedence, strongest first: a unit with no unit enablement or with its
 * switch off is `off`, whatever else holds, because nothing would run even if
 * the rest were cured. `unavailable` comes next: the server switch is off, or
 * the unit's dormancy is `unavailable` (the stored manifest cannot be read,
 * the manifest has no surface at the unit's scope, its config schema cannot
 * be used, or, for a household or user unit, the server's settings do not fit
 * it, #697). Either way only a server admin can bring the unit back,
 * and a code that said `on` while nothing runs would mislead a client that
 * announces the code alone (the glossary's Server switch: nothing runs for
 * anyone while it is off; the ability path refuses an unreadable manifest,
 * PR #1155 review). A dormancy of `needs_configuration` follows, cured by
 * supplying a conforming document (the server's, for the Server unit);
 * neither is hidden behind consent the unit could give and still not be
 * served. A unit whose consent standing holds it in review reads
 * `review_pending`; only then `on`.
 *
 * The standing holds the unit in review when a required permission is
 * outstanding, whether the unit owes it or a server admin must answer it
 * (`outstanding_elsewhere`), or when an optional permission it granted has a
 * risk that has since risen (`risk_raised`): activation asks it to re-consent
 * to that one too, so the state agrees with what it was told (#1661). A
 * required permission that is `ungrantable` holds it in review as well,
 * though no consent act can answer it, in the unit or at the server: a
 * server admin or a plugin update has to change it first (#1827). So not
 * every `review_pending` is cleared by consenting. An
 * optional permission the unit refused or never chose only switches its
 * feature off, and an optional one the server owns is not the unit's to
 * answer, so neither holds it in review (#1149). The Server unit is read by
 * the same rule: stale consent on an optional server-scope permission holds it
 * in review too.
 */
export function derivePluginUnitState(input: {
  readonly anchored: boolean;

  /** What `derivePluginUnitDormancy` worked out for the unit on this read (#1151). */
  readonly dormancy: PluginUnitDormancy | null;

  readonly enabled: boolean;

  /** The plugin's server switch, under which the unit's own switch sits. */
  readonly serverEnabled: boolean;

  /** The unit's consent standing, which the caller already holds from the same read. */
  readonly standing: Pick<PluginConsentStanding, 'outstanding' | 'optionalOff'>;
}): PluginUnitStateCode {
  if (!input.anchored || !input.enabled) {
    return 'off';
  }

  if (!input.serverEnabled) {
    return 'unavailable';
  }

  if (input.dormancy !== null) {
    return STATE_OF_DORMANCY[input.dormancy];
  }

  const owesRequired = input.standing.outstanding.length > 0;
  const owesStaleOptional = input.standing.optionalOff.some((check) => check.kind === 'risk_raised');

  return owesRequired || owesStaleOptional ? 'review_pending' : 'on';
}
