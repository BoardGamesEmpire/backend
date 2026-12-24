import type { Prisma } from '@bge/database';
import { Reach, Theme } from '@bge/database';

/** A user's own settings: those that do something (#725). */
export interface UserSettingsView {
  readonly accentColor: string | null;
  readonly allowEventInvitesFrom: Reach;
  readonly allowFriendRequests: boolean;
  readonly allowHouseholdInvitesFrom: Reach;

  /** A language tag, such as `pt-BR`. */
  readonly language: string | null;

  /** Whether others in an event chat are told that this user is typing (#1549). */
  readonly shareTyping: boolean;

  readonly showCollectionToFriends: boolean;
  readonly theme: Theme;
}

/** The settings, with the server's policies that limit two of them. */
export interface UserSettingsEnvelope {
  readonly limits: { readonly eventInviteePolicy: Reach; readonly householdInviteePolicy: Reach };
  readonly settings: UserSettingsView;
}

export const USER_SETTINGS_SELECT = {
  accentColor: true,
  allowEventInvitesFrom: true,
  allowFriendRequests: true,
  allowHouseholdInvitesFrom: true,
  languageTag: { select: { tag: true } },
  shareTyping: true,
  showCollectionToFriends: true,
  theme: true,
} as const satisfies Prisma.UserPreferencesSelect;

export type UserSettingsRow = Prisma.UserPreferencesGetPayload<{ select: typeof USER_SETTINGS_SELECT }>;

/**
 * What a user with no settings row reads: the schema's column defaults, as the
 * invite gate and friend requests already read a missing row (#725).
 */
const DEFAULT_SETTINGS: UserSettingsView = {
  accentColor: null,
  allowEventInvitesFrom: Reach.Public,
  allowFriendRequests: true,
  allowHouseholdInvitesFrom: Reach.Public,
  language: null,
  shareTyping: true,
  showCollectionToFriends: true,
  theme: Theme.System,
};

export function toUserSettingsView(row: UserSettingsRow | null): UserSettingsView {
  if (row === null) {
    return DEFAULT_SETTINGS;
  }

  const { languageTag, ...settings } = row;

  return { ...settings, language: languageTag?.tag ?? null };
}
