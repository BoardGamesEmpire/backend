import { Action, ResourceType } from '@bge/database';
import type { LiveAuthorization, LiveRecheckTarget, LiveTopicAffectedBy, LiveTopicType } from '@bge/live';
import { RegisterLiveTopicType } from '@bge/live';
import { PermissionUpdatedEvent, RolePermissionChangedEvent } from '@bge/permission-catalog';
import { AbilityService, everyAbilityCan } from '@bge/permissions';
import type { ServerLogLevel } from '@bge/server-logs';
import { parseServerLogTopic, SERVER_LOG_LEVELS, serverLogTopic } from '@bge/server-logs';
import { Injectable } from '@nestjs/common';

/** Everyone who follows the server's logs, at any level. */
const EVERY_FOLLOWER: readonly LiveRecheckTarget[] = SERVER_LOG_LEVELS.map((level) => ({
  topic: serverLogTopic(level),
}));

/**
 * The server's logs as live topics, one per level: `server:logs:<level>`
 * (#876). It admits whoever may `manage` the `ServerLog` resource type, which
 * `manage:server_log` gives an Admin. Anyone else is refused as `'not-found'`,
 * as for a live topic that doesn't exist. It asks for `manage` and not `read`,
 * because a Moderator reads every type.
 *
 * An edit of a permission or a grant re-checks every follower at once. Two
 * changes are left to the live sweep, which finds them within five minutes:
 * - A user's server role changing, which no domain event announces (#422).
 * - A subscribe that lands between the edit's domain event and the flush of
 *   the cached permission graphs, which the permission catalog does after it
 *   (#772): it is judged on the permissions from before the edit.
 */
@RegisterLiveTopicType()
@Injectable()
export class ServerLogsLiveTopic implements LiveTopicType<ServerLogLevel, null> {
  readonly affectedBy: readonly LiveTopicAffectedBy[] = [
    { event: PermissionUpdatedEvent.eventName, targets: () => EVERY_FOLLOWER },
    { event: RolePermissionChangedEvent.eventName, targets: () => EVERY_FOLLOWER },
  ];

  readonly name = 'server-logs';

  constructor(private readonly abilities: AbilityService) {}

  /** Judged on the current scope's abilities, which the live namespace primes as the subscriber. */
  async authorize(): Promise<LiveAuthorization<null>> {
    return everyAbilityCan(this.abilities.getCurrentAbilities(), Action.manage, ResourceType.ServerLog)
      ? { allowed: true, state: null }
      : { allowed: false, refusal: 'not-found' };
  }

  parse(topic: string): ServerLogLevel | null {
    return parseServerLogTopic(topic);
  }
}
