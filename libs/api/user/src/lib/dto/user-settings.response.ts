import { Reach, Theme } from '@bge/database';
import { ApiProperty } from '@nestjs/swagger';
import type { UserSettingsEnvelope, UserSettingsView } from '../settings/user-settings.view';

export class UserSettingsResponseDto implements UserSettingsView {
  @ApiProperty({ type: String, nullable: true, description: 'A hex color in lower case' })
  accentColor!: string | null;

  @ApiProperty({ enum: Reach, enumName: 'Reach', description: 'Who may place the user on an event' })
  allowEventInvitesFrom!: Reach;

  @ApiProperty()
  allowFriendRequests!: boolean;

  @ApiProperty({ enum: Reach, enumName: 'Reach', description: 'Who may invite the user to a household' })
  allowHouseholdInvitesFrom!: Reach;

  @ApiProperty({ type: String, nullable: true, description: 'A language tag, such as `pt-BR`' })
  language!: string | null;

  @ApiProperty({ description: 'Whether others in an event chat are told that the user is typing there' })
  shareTyping!: boolean;

  @ApiProperty({
    description:
      "Whether the user's friends, friends of friends and extended network may see their collection. When false, " +
      "everyone still sees `Public` entries, and the user's households still see the games shared with them.",
  })
  showCollectionToFriends!: boolean;

  @ApiProperty({ enum: Theme, enumName: 'Theme' })
  theme!: Theme;
}

export class UserSettingsLimitsDto {
  @ApiProperty({ enum: Reach, enumName: 'Reach', description: "The server's policy on who may be placed on an event" })
  eventInviteePolicy!: Reach;

  @ApiProperty({
    enum: Reach,
    enumName: 'Reach',
    description: "The server's policy on who may be invited to a household",
  })
  householdInviteePolicy!: Reach;
}

export class UserSettingsEnvelopeDto implements UserSettingsEnvelope {
  @ApiProperty({ type: UserSettingsLimitsDto })
  limits!: UserSettingsLimitsDto;

  @ApiProperty({ type: UserSettingsResponseDto })
  settings!: UserSettingsResponseDto;
}
