/**
 * A request to post a plugin artifact named none of a link, a file and a
 * registry entry (#1097), or more than one (#1094). `name` is the stable code a
 * client can match on; `reason` says which: `both` means more than one source.
 * The error lives here, not in the plugin artifacts lib, because the choice of
 * source belongs to the request's shape at the HTTP edge.
 */
export class PluginArtifactSourceError extends Error {
  override readonly name = 'PluginArtifactSourceError';

  constructor(readonly reason: 'none' | 'both') {
    super(
      reason === 'both'
        ? 'Send the plugin artifact as exactly one of a link, a file or a registry entry, not more than one.'
        : 'Send the plugin artifact as a link, a file or a registry entry.',
    );
  }
}
