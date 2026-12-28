import { sanitizeMarkdown } from '@bge/content-format';
import type { UserProfile } from '@bge/database';
import {
  Action,
  blockWith,
  DatabaseService,
  isPrismaDependentRecordNotFoundError,
  profileOpenTo,
  Reach,
  ResourceType,
} from '@bge/database';
import { t } from '@bge/i18n';
import { AbilityService, resolveActingUserIdOrNull } from '@bge/permissions';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import assert from 'node:assert';
import type { UpdateUserProfileDto } from '../dto/update-user-profile.dto';
import type { ClosedProfileView, ProfileRow, UserProfileView } from './profile-view';
import { CLOSED_PROFILE_SELECT, PROFILE_SELECT, toProfileView } from './profile-view';

@Injectable()
export class UserProfileService {
  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
  ) {}

  /**
   * A user's profile, as the caller may see it (#819).
   *
   * Read through the caller's `UserProfile` read conditions: their own
   * profile, a friend's that reaches friends, a friend of a friend's that
   * reaches friends of friends (#496), one in their extended network that
   * reaches it (#497), and every `Public` one, or every profile for staff.
   * The reads by reach leave out a banned user's profile (#840).
   *
   * A profile closed to the caller answers with its owner's username, and says
   * it is closed (#1909). Anything else the caller can't read answers 404, the
   * same as a user with no profile ({@link readClosedProfile}).
   *
   * Searchable plays no part here: it decides whether a profile is offered to
   * search, not who may read it.
   */
  async getProfile(userId: string): Promise<ClosedProfileView | UserProfileView> {
    const profile = (await this.readOpenProfile(userId)) ?? (await this.readClosedProfile(userId));

    assert(profile, profileNotFound(userId));

    return profile;
  }

  /** The acting user's own profile, owner-only fields included ({@link readsAsOwner}). It is never closed to them, so it is served or 404. */
  async getOwnProfile(): Promise<UserProfileView> {
    const userId = this.abilityService.getActingUserId();
    const profile = await this.readOpenProfile(userId);

    assert(profile, profileNotFound(userId));

    return profile;
  }

  /** The profile under the caller's `UserProfile` read conditions, or `null` when they admit none. */
  private async readOpenProfile(userId: string): Promise<UserProfileView | null> {
    const row = await this.db.userProfile.findUnique({
      where: {
        userId,
        // eslint-disable-next-line no-restricted-syntax -- single-row fetch by user id, not a collection read
        AND: this.abilityService.getCurrentResourceConditions(ResourceType.UserProfile, Action.read),
      },
      select: PROFILE_SELECT,
    });

    return row && toProfileView(row, this.readsAsOwner(row));
  }

  /**
   * What the caller is told of a profile they couldn't read: whose it is, when
   * it is closed to them, or `null` (#1909).
   *
   * Closed describes the two people, not the caller's permissions, so this asks
   * `profileOpenTo` whether the profile is open to them. An API key without the
   * key scope for a profile that is open to its owner gets `null`: that profile
   * isn't closed, and the key has no claim to the username. Staff permissions
   * don't open a profile, so a staff member's key without theirs is told it is
   * closed, as any user is.
   *
   * Who is told is a matter of permissions. A caller that couldn't read the
   * profile if it were `Public`, such as an API key scoped to its owner's own
   * profile, gets `null`. It is refused the profiles anyone may read, so a
   * closed one is no reason to give it a username.
   *
   * `null` too for a banned user's profile, and where either has blocked the
   * other. An actor with no user has no relationship to describe, and a profile
   * is never closed to its owner, so neither is asked.
   */
  private async readClosedProfile(userId: string): Promise<ClosedProfileView | null> {
    const viewerId = resolveActingUserIdOrNull(this.abilityService);

    if (viewerId === null || viewerId === userId) {
      return null;
    }

    const row = await this.db.userProfile.findFirst({
      where: {
        userId,
        user: { is: { banned: false, NOT: blockWith(viewerId) } },
        NOT: profileOpenTo(viewerId),
      },
      select: CLOSED_PROFILE_SELECT,
    });

    return row && this.couldReadIfPublic(row)
      ? { closed: true, userId: row.userId, username: row.user.username }
      : null;
  }

  /** Whether the caller's read permissions would admit this profile at the widest reach. Its owner isn't banned, or it wouldn't be asked. */
  private couldReadIfPublic({ id, userId }: Pick<UserProfile, 'id' | 'userId'>): boolean {
    return this.abilityService.currentActorCan(Action.read, ResourceType.UserProfile, {
      id,
      userId,
      reach: Reach.Public,
      user: { banned: false },
    });
  }

  /**
   * Whether the actor is served the profile's owner-only fields: they act for
   * its owner, and may read it by ownership alone (#1960).
   *
   * An API key acts for the user who made it, so the id alone would serve these
   * fields to a key scoped to public profiles. The check asks whether the actor
   * may read the profile whatever its reach, which none of the reads by reach
   * can answer. It asks at every reach rather than naming none, because an
   * operator can edit a condition: `{ reach: { not: 'Private' } }` matches a
   * check that names no reach. It names the profile's id for a key scope pinned
   * to that profile. An actor with no user behind it owns no profile, so it is
   * served the shared fields rather than refused.
   */
  private readsAsOwner({ id, userId }: Pick<ProfileRow, 'id' | 'userId'>): boolean {
    return (
      userId === resolveActingUserIdOrNull(this.abilityService) &&
      Object.values(Reach).every((reach) =>
        this.abilityService.currentActorCan(Action.read, ResourceType.UserProfile, { id, userId, reach }),
      )
    );
  }

  /**
   * The acting user's edit to their own profile (#819). Answers with the
   * profile as its owner sees it, or without the owner-only fields for an API
   * key that may edit the profile and not read it as its owner does (#1960).
   *
   * The write names the caller's own row and binds their `UserProfile` update
   * conditions to it, so it can never reach another user's profile. A row the
   * conditions exclude answers 403. No profile at all answers 404, which a
   * brand-new user can meet, since provisioning writes the profile after
   * signup, detached from it.
   */
  async updateOwnProfile(dto: UpdateUserProfileDto): Promise<UserProfileView> {
    assert(Object.keys(dto).length > 0, new BadRequestException(t('common.at_least_one_field')));

    const userId = this.abilityService.getActingUserId();
    const { bio, ...fields } = dto;

    try {
      const row = await this.db.userProfile.update({
        where: {
          userId,
          // eslint-disable-next-line no-restricted-syntax -- single-row write by user id, not a collection read
          AND: this.abilityService.getCurrentResourceConditions(ResourceType.UserProfile, Action.update),
        },
        data: bio === undefined ? fields : { ...fields, bio: sanitizedBio(bio) },
        select: PROFILE_SELECT,
      });

      return toProfileView(row, this.readsAsOwner(row));
    } catch (error) {
      if (!isPrismaDependentRecordNotFoundError(error)) {
        throw error;
      }

      const exists = await this.db.userProfile.count({ where: { userId } });
      throw exists === 0 ? profileNotFound(userId) : new ForbiddenException(t('common.forbidden.update'));
    }
  }
}

/** The refusal for a profile that isn't there, or that the caller may not be told of. */
function profileNotFound(userId: string): NotFoundException {
  return new NotFoundException(t('errors.user.profile_not_found', { id: userId }));
}

/**
 * Sanitized as every stored description is (#714), and trimmed before it is,
 * so that what's stored is what was sanitized. A bio with nothing left once
 * sanitized is cleared. Only blank lines are cut from its start, since
 * leading spaces can be Markdown, such as an indented code block.
 */
function sanitizedBio(bio: string | null): string | null {
  if (bio === null) {
    return null;
  }

  const sanitized = sanitizeMarkdown(bio.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd());
  return sanitized.trim() === '' ? null : sanitized;
}
