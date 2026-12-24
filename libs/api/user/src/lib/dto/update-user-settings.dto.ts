import { Reach, Theme } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import { ReachProperty } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsEnum, IsOptional, IsString, Matches, MaxLength, ValidateIf } from 'class-validator';

/** The reaches the invite gate serves (#278, #496). It admits nobody at `ExtendedNetwork` (#497). */
export const INVITE_SETTING_REACHES = [Reach.Public, Reach.FriendsOfFriends, Reach.Friends, Reach.Private] as const;
export type InviteSettingReach = (typeof INVITE_SETTING_REACHES)[number];

const INVITE_REACH_DESCRIPTION =
  "`Public`: anyone. `FriendsOfFriends`: the user's friends and friends of friends. `Friends`: the user's friends. " +
  "`Private`: no one. The server's policy, in `limits`, still applies, and the stricter of the two decides.";

/**
 * The value as sent. Implicit conversion would turn any non-empty string into
 * true, so `"false"` would switch a setting on, and an object into the string
 * "[object Object]".
 */
const asSent = Transform(({ obj, key }) => obj[key]);

/** So one colour is stored in one spelling. */
const lowerCased = Transform(({ value }) => (typeof value === 'string' ? value.toLowerCase() : value));

/** Validated whenever it is sent, null included: its column keeps a value, so null is refused, not stored. */
const validatedWhenSent = ValidateIf((_, value) => value !== undefined);

/**
 * A user's edit to their own settings (#725). Every field is optional, and one
 * left out is left as it is. The settings nothing reads yet are refused like
 * any other unknown field, and so are the notification settings (#1245).
 */
export class UpdateUserSettingsDto {
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'A hex color such as `#1a2b3c`, stored in lower case. Null clears it.',
    pattern: '^#[0-9a-fA-F]{6}$',
  })
  @IsOptional()
  @lowerCased
  @Matches(/^#[0-9a-f]{6}$/i, { message: i18nValidationMessage('validation.isHexColor') })
  accentColor?: string | null;

  @ReachProperty({
    reaches: INVITE_SETTING_REACHES,
    description: `Who may place the user on an event. ${INVITE_REACH_DESCRIPTION}`,
  })
  allowEventInvitesFrom?: InviteSettingReach;

  @ApiPropertyOptional({ description: 'Whether other users may send a friend request.' })
  @validatedWhenSent
  @asSent
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  allowFriendRequests?: boolean;

  @ReachProperty({
    reaches: INVITE_SETTING_REACHES,
    description: `Who may invite the user to a household. ${INVITE_REACH_DESCRIPTION}`,
  })
  allowHouseholdInvitesFrom?: InviteSettingReach;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'A language tag the server knows, such as `pt-BR`. Null clears it. A new language can take up to a minute ' +
      "to show in the server's messages.",
    maxLength: LANGUAGE_TAG_MAX_LENGTH,
  })
  @IsOptional()
  @asSent
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MaxLength(LANGUAGE_TAG_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  language?: string | null;

  @ApiPropertyOptional({
    description: 'Whether others in an event chat are told that the user is typing there.',
  })
  @validatedWhenSent
  @asSent
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  shareTyping?: boolean;

  @ApiPropertyOptional({
    description:
      "Whether the user's friends, friends of friends and extended network may see their collection, each entry as far " +
      "as its reach allows. When false, everyone still sees `Public` entries, and the user's households still see the " +
      'games shared with them.',
  })
  @validatedWhenSent
  @asSent
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  showCollectionToFriends?: boolean;

  @ApiPropertyOptional({ enum: Theme, enumName: 'Theme' })
  @validatedWhenSent
  @IsEnum(Theme, { message: i18nValidationMessage('validation.isEnum') })
  theme?: Theme;
}
