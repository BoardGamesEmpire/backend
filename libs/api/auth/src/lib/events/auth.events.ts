import { AuditExclude, MutationEvent } from '@bge/actor-context';
import type { User } from '@bge/database';
import { ResourceType } from '@bge/database';
import type { SessionEnding } from '../auth-storage';
import { AuthEvent } from '../constants';

/**
 * Domain mutation events for the auth aggregate (#57 emit-site migration).
 *
 * Payloads carry ROW STATE (before/after snapshots) plus listener-facing
 * context; the acting actor, source, and correlationId live in CLS and are
 * read at handle time — never on the payload. Audited by default.
 */

type UserCreatedSnapshot = Readonly<Pick<User, 'id' | 'username' | 'email' | 'isAnonymous'>>;

/**
 * Emitted by the better-auth `user.create.after` database hook once a User
 * row exists. The snapshot is deliberately minimal — listeners that need
 * more (profile provisioning, etc.) fetch the row by `subjectId`.
 *
 * `email` stays on the in-process payload but is stripped from persisted
 * audit snapshots (registration PII posture).
 */
@AuditExclude(['email'] satisfies readonly (keyof User & string)[])
export class UserCreatedEvent extends MutationEvent<User> {
  static readonly eventName = AuthEvent.UserCreated;
  declare readonly before: null;
  declare readonly after: UserCreatedSnapshot;
  readonly subject = ResourceType.User;
  readonly subjectId: string;

  /**
   * The username the sign-in asked for, when it was taken and `after.username`
   * is its first free variant (#912); else null. Listener-facing context, not
   * row state.
   */
  readonly requestedUsername: string | null;

  constructor(after: UserCreatedSnapshot, initiatedAt: Date, requestedUsername: string | null = null) {
    super(null, after, initiatedAt);
    this.requestedUsername = requestedUsername;
    this.subjectId = after.id;
  }
}

/**
 * Emitted by the session storage once a session, or all of a user's sessions,
 * has ended (#1535), so a live connection holding one can be closed.
 *
 * Not a {@link MutationEvent}: it carries no row, and nothing here audits it
 * (auditing session changes is #1414). It carries no session token.
 */
export class SessionEndedEvent {
  static readonly eventName = AuthEvent.SessionEnded;

  constructor(readonly ending: SessionEnding) {}
}
