import { PluginReleaseChannel, ProviderLinkingPolicy, Reach, SmtpSecurity } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

/**
 * A century. Each reader turns a day count into a date, `now` minus a
 * retention or `now` plus the reclaim window, and not far past this the date
 * leaves what Postgres stores (4713 BC is its earliest timestamp, about 2.4
 * million days back) and then what JavaScript can represent. So a larger value
 * passes validation and fails in its reader, with a 500 on the reject route
 * and a thrown sweep. A retention longer than a century is unlimited in
 * practice, and the audit retention takes `null` for that.
 *
 * The database holds the three columns to the same range with CHECK
 * constraints (migration 20261005000000_system_setting_day_bounds), so a
 * change here needs a migration too.
 */
const MAX_DAYS = 36_500;

/**
 * Every client shows the name as the server's label, and the anonymous
 * discovery document serves it to anyone who asks, so it is kept to a
 * label's length.
 */
const MAX_NAME_LENGTH = 100;

/**
 * The levels the server's invitee policies take, for households (#278) and
 * events (#546): everyone, friends of friends (#496), or friends. `Private`
 * would turn every invite of that kind off. The extended network isn't one
 * (#497): at three friendship steps it is close to `Public`, and an invite
 * that went through would tell the inviter whether the invitee is in their
 * extended network. The invitee gate refuses it, should a write skip this
 * PATCH.
 */
const INVITEE_POLICIES = [Reach.Public, Reach.FriendsOfFriends, Reach.Friends] as const;

/**
 * How long a password reset link may work, in minutes: at least a quarter of
 * an hour, since mail can be slow, and at most a week (#654). The default
 * lives in the schema. A CHECK constraint holds the column to the same range
 * (migration 20261107120000_outgoing_mail), so a change here needs a migration
 * too.
 */
export const PASSWORD_RESET_LINK_LIFETIME_MINUTES = { min: 15, max: 10_080 } as const;

/**
 * How long a live date lasts, in hours: at least one, and at most three days
 * (#1747). A live date ends on its own at the later of its scheduled end and
 * this many hours after it went live; once a host reopens it, this many hours after the reopening. The default lives in
 * the schema. A CHECK constraint holds the column to the same
 * range (migration 20261211120000_live_date), so a change here needs a
 * migration too.
 */
export const LIVE_DATE_AUTO_END_HOURS = { min: 1, max: 72 } as const;

/**
 * How long an import may wait for a throttled DataGateway, in hours: at least
 * one, and at most a week (#928). The default (24, long enough to outlast one
 * daily quota reset) lives in the schema. A CHECK constraint holds the column
 * to the same range (migration 20261215120000_gateway_throttle_max_wait), so a
 * change here needs a migration too.
 */
export const GATEWAY_THROTTLE_MAX_WAIT_HOURS = { min: 1, max: 168 } as const;

/**
 * How long before a date starts an attendee can check themselves in to it
 * while nobody has opened it, in hours: from the start itself to 12 hours
 * before, the earliest a host may open a date (#1747, #1748). Their check-in
 * makes the date live. The default lives in the schema. A CHECK constraint
 * holds the column to the same range (migration
 * 20261211140000_self_check_in_hours), so a change here needs a migration too.
 */
export const SELF_CHECK_IN_HOURS_BEFORE_START = { min: 0, max: 12 } as const;

/**
 * The largest file one upload may carry, in mebibytes: from one up to a tebibyte
 * (#62, #1251). The default (1 GiB) lives in the schema. The setting is in
 * mebibytes and not bytes because a byte count past 2 GiB does not fit the
 * settings JSON's plain numbers. A CHECK constraint holds the column to the
 * same range (migration 20261218120000_media_uploads), so a change here needs a
 * migration too.
 */
export const MAX_UPLOAD_MEBIBYTES = { min: 1, max: 1_048_576 } as const;

/**
 * How many uploads one user may have in progress at once (#62, #1251). The
 * default lives in the schema. A CHECK constraint holds the column to the same
 * range (migration 20261218120000_media_uploads), so a change here needs a
 * migration too.
 */
export const MAX_OPEN_UPLOADS_PER_USER = { min: 1, max: 100 } as const;

/**
 * How long an upload may sit without a byte arriving before it expires, in
 * hours: at least one, and at most thirty days (#62, #1251). The default lives
 * in the schema. A CHECK constraint holds the column to the same range
 * (migration 20261218120000_media_uploads), so a change here needs a migration
 * too.
 */
export const UPLOAD_IDLE_EXPIRY_HOURS = { min: 1, max: 720 } as const;

/** Long enough for any host name (253), a user name or an address (254). */
const MAX_MAIL_SETTING_LENGTH = 255;

const trimStrings = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/**
 * Partial update for the `SystemSetting` singleton row. A property the body
 * omits is left unchanged.
 *
 * Each property validates under `@ValidateIf(value !== undefined)` rather than
 * `@IsOptional`, which also skips validation for `null` and lets it reach a
 * column that is not nullable (#571). `auditLogRetentionDays` is the one
 * nullable column, and there `null` means unlimited retention.
 */
export class UpdateSystemSettingsDto {
  @ApiPropertyOptional({
    description:
      'The server display name. Clients read it from /.well-known/bge-identity to label the server when a user is choosing which server to add. Surrounding whitespace is trimmed, and a blank name is rejected.',
    maxLength: MAX_NAME_LENGTH,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(MAX_NAME_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  // Trim before validation, so a whitespace-only name collapses to '' and
  // answers 400 rather than labelling the server with nothing, and the length
  // is measured without the padding.
  @Transform(trimStrings)
  name?: string;

  @ApiPropertyOptional({
    description: 'Whether to allow users to reset their passwords',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  allowPasswordResets?: boolean;

  @ApiPropertyOptional({
    description:
      'Whether people can create a user for themselves. Off refuses registering with an email address and password, a first sign-in through a sign-in provider, and anonymous sign-in.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  allowUserRegistration?: boolean;

  @ApiPropertyOptional({
    description:
      'Whether people can register with an email address and password. That needs allowUserRegistration on as well. Off still lets people register through a sign-in provider, and registered users keep signing in with their passwords.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  allowEmailRegistration?: boolean;

  @ApiPropertyOptional({
    description: 'Whether to allow users to change their usernames',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  allowUsernameChange?: boolean;

  @ApiPropertyOptional({
    description:
      'How long to keep feedback reports, in days. Feedback reports older than this will be automatically deleted.',
    minimum: 1,
    maximum: MAX_DAYS,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(MAX_DAYS, { message: i18nValidationMessage('validation.max') })
  feedbackReportRetentionDays?: number;

  @ApiPropertyOptional({
    description:
      'Whether the server should apply redaction to feedback reports before storing them. If false, the server will store feedback reports as-is and rely on clients to apply redaction.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  feedbackReportServerRedactionEnabled?: boolean;

  @ApiPropertyOptional({
    description: 'Whether a media contribution waits for staff approval before it is published.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  requireContributionApproval?: boolean;

  @ApiPropertyOptional({
    description: 'How long the contributor of a rejected media contribution has to reclaim it, in days.',
    minimum: 1,
    maximum: MAX_DAYS,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(MAX_DAYS, { message: i18nValidationMessage('validation.max') })
  contributionReclaimDays?: number;

  @ApiPropertyOptional({
    description: 'How long to keep audit log entries, in days. Null keeps them indefinitely.',
    minimum: 1,
    maximum: MAX_DAYS,
    nullable: true,
    type: Number,
  })
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(MAX_DAYS, { message: i18nValidationMessage('validation.max') })
  auditLogRetentionDays?: number | null;

  @ApiPropertyOptional({
    description: 'Whether a language a gateway reports waits for admin review instead of being added automatically.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  reviewGatewayLanguages?: boolean;

  @ApiPropertyOptional({
    description:
      'Whether a platform a DataGateway lists that matches no record waits for review instead of being added.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  reviewGatewayPlatforms?: boolean;

  @ApiPropertyOptional({
    description:
      'Whether a category a DataGateway lists that matches no record waits for review instead of being added.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  reviewGatewayCategories?: boolean;

  @ApiPropertyOptional({
    description:
      'Whether a mechanic a DataGateway lists that matches no record waits for review instead of being added.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  reviewGatewayMechanics?: boolean;

  @ApiPropertyOptional({
    description:
      "Who may be invited to a household. Public: anyone. FriendsOfFriends: the inviter's friends and friends of friends, unless a block stands between them. Friends: only the inviter's friends. Under FriendsOfFriends and Friends, each is invited from their account, and every invite by email address is refused. Under FriendsOfFriends, whether an invite goes through shows the inviter whether that user shares a friend with them. A user's own preference can narrow this, never widen it.",
    enum: INVITEE_POLICIES,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(INVITEE_POLICIES, { message: i18nValidationMessage('validation.isIn') })
  householdInviteePolicy?: (typeof INVITEE_POLICIES)[number];

  @ApiPropertyOptional({
    description:
      "Who may be placed on an event by id, at its creation or later. Public: anyone. FriendsOfFriends: the inviter's friends and friends of friends, unless a block stands between them. Friends: only the inviter's friends. Under FriendsOfFriends, whether a placement goes through shows the inviter whether that user shares a friend with them. A user's own preference can narrow this, never widen it.",
    enum: INVITEE_POLICIES,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(INVITEE_POLICIES, { message: i18nValidationMessage('validation.isIn') })
  eventInviteePolicy?: (typeof INVITEE_POLICIES)[number];

  @ApiPropertyOptional({
    description: 'The SMTP server outgoing mail goes through. Null clears it, which stops outgoing mail.',
    maxLength: MAX_MAIL_SETTING_LENGTH,
    nullable: true,
    type: String,
  })
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(MAX_MAIL_SETTING_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @Transform(trimStrings)
  smtpHost?: string | null;

  @ApiPropertyOptional({ description: "The SMTP server's port.", minimum: 1, maximum: 65_535 })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(65_535, { message: i18nValidationMessage('validation.max') })
  smtpPort?: number;

  @ApiPropertyOptional({
    description:
      'How the connection to the SMTP server is secured. StartTls: a plain connection upgraded to TLS. ImplicitTls: TLS from the first byte. None: no TLS, for a trusted local relay.',
    enum: SmtpSecurity,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(SmtpSecurity, { message: i18nValidationMessage('validation.isEnum') })
  smtpSecurity?: SmtpSecurity;

  @ApiPropertyOptional({
    description: 'The user name the SMTP server asks for. Null means none.',
    maxLength: MAX_MAIL_SETTING_LENGTH,
    nullable: true,
    type: String,
  })
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(MAX_MAIL_SETTING_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @Transform(trimStrings)
  smtpUser?: string | null;

  @ApiPropertyOptional({
    description:
      'The password the SMTP server asks for. It is stored encrypted and never returned: a read says only whether one is set. Null clears it. It is not trimmed, since a password may begin or end with a space.',
    maxLength: MAX_MAIL_SETTING_LENGTH,
    nullable: true,
    type: String,
  })
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(MAX_MAIL_SETTING_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  smtpPassword?: string | null;

  @ApiPropertyOptional({
    description: 'The address outgoing mail comes from. Null clears it, which stops outgoing mail.',
    maxLength: MAX_MAIL_SETTING_LENGTH,
    nullable: true,
    type: String,
  })
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsEmail({}, { message: i18nValidationMessage('validation.isEmail') })
  @MaxLength(MAX_MAIL_SETTING_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @Transform(trimStrings)
  mailFromAddress?: string | null;

  @ApiPropertyOptional({
    description: 'How long a password reset link works, in minutes.',
    minimum: PASSWORD_RESET_LINK_LIFETIME_MINUTES.min,
    maximum: PASSWORD_RESET_LINK_LIFETIME_MINUTES.max,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(PASSWORD_RESET_LINK_LIFETIME_MINUTES.min, { message: i18nValidationMessage('validation.min') })
  @Max(PASSWORD_RESET_LINK_LIFETIME_MINUTES.max, { message: i18nValidationMessage('validation.max') })
  passwordResetLinkLifetimeMinutes?: number;

  @ApiPropertyOptional({
    description: 'How long an import waits for a busy DataGateway before giving up, in hours.',
    minimum: GATEWAY_THROTTLE_MAX_WAIT_HOURS.min,
    maximum: GATEWAY_THROTTLE_MAX_WAIT_HOURS.max,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(GATEWAY_THROTTLE_MAX_WAIT_HOURS.min, { message: i18nValidationMessage('validation.min') })
  @Max(GATEWAY_THROTTLE_MAX_WAIT_HOURS.max, { message: i18nValidationMessage('validation.max') })
  gatewayThrottleMaxWaitHours?: number;

  @ApiPropertyOptional({
    description:
      'How long a live date lasts, in hours. A live date ends on its own at the later of its scheduled end and this many hours after it went live; once a host reopens it, this many hours after the reopening. A change applies on the next read, including to dates live now.',
    minimum: LIVE_DATE_AUTO_END_HOURS.min,
    maximum: LIVE_DATE_AUTO_END_HOURS.max,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(LIVE_DATE_AUTO_END_HOURS.min, { message: i18nValidationMessage('validation.min') })
  @Max(LIVE_DATE_AUTO_END_HOURS.max, { message: i18nValidationMessage('validation.max') })
  liveDateAutoEndHours?: number;

  @ApiPropertyOptional({
    description:
      'How long before a date starts an attendee can check themselves in to it while nobody has opened it, in hours. Their check-in makes the date live, so this is how early one arrival can start the night. 0 means from the start. Once a date is live, attendees check themselves in at any time. A change applies to the next check-in.',
    minimum: SELF_CHECK_IN_HOURS_BEFORE_START.min,
    maximum: SELF_CHECK_IN_HOURS_BEFORE_START.max,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(SELF_CHECK_IN_HOURS_BEFORE_START.min, { message: i18nValidationMessage('validation.min') })
  @Max(SELF_CHECK_IN_HOURS_BEFORE_START.max, { message: i18nValidationMessage('validation.max') })
  selfCheckInHoursBeforeStart?: number;

  @ApiPropertyOptional({
    description:
      'The largest file one upload may carry, in mebibytes. A file sent in a single multipart request is also held to 50 MiB. A change applies to the next upload.',
    minimum: MAX_UPLOAD_MEBIBYTES.min,
    maximum: MAX_UPLOAD_MEBIBYTES.max,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(MAX_UPLOAD_MEBIBYTES.min, { message: i18nValidationMessage('validation.min') })
  @Max(MAX_UPLOAD_MEBIBYTES.max, { message: i18nValidationMessage('validation.max') })
  maxUploadMebibytes?: number;

  @ApiPropertyOptional({
    description:
      'How many uploads one user may have in progress at once. An upload counts from when it opens until it finishes, is cancelled or expires. A change applies to the next upload.',
    minimum: MAX_OPEN_UPLOADS_PER_USER.min,
    maximum: MAX_OPEN_UPLOADS_PER_USER.max,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(MAX_OPEN_UPLOADS_PER_USER.min, { message: i18nValidationMessage('validation.min') })
  @Max(MAX_OPEN_UPLOADS_PER_USER.max, { message: i18nValidationMessage('validation.max') })
  maxOpenUploadsPerUser?: number;

  @ApiPropertyOptional({
    description:
      'How long an upload may sit without a byte arriving before it expires and its staged file is removed, in hours. A change applies to the next upload.',
    minimum: UPLOAD_IDLE_EXPIRY_HOURS.min,
    maximum: UPLOAD_IDLE_EXPIRY_HOURS.max,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(UPLOAD_IDLE_EXPIRY_HOURS.min, { message: i18nValidationMessage('validation.min') })
  @Max(UPLOAD_IDLE_EXPIRY_HOURS.max, { message: i18nValidationMessage('validation.max') })
  uploadIdleExpiryHours?: number;

  @ApiPropertyOptional({
    description:
      "Whether a sign-in provider's sign-in can link itself to the registered user with the same email. SignedIn: only a signed-in user links a provider, from their sign-in methods. AutomaticWhenVerified: a provider sign-in links itself when the provider and this server have both verified the email. Anyone who controls a registered user's verified email at a provider can then sign in as that user, the Owner included.",
    enum: ProviderLinkingPolicy,
    enumName: 'ProviderLinkingPolicy',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(ProviderLinkingPolicy, { message: i18nValidationMessage('validation.isEnum') })
  providerLinkingPolicy?: ProviderLinkingPolicy;

  @ApiPropertyOptional({
    description:
      "The plugin release channels the server accepts. Dev, Beta and Stable exist, and Stable alone is the default. A plugin release is offered only on a channel in this set, or in a registry source's own set where it has one, or on one of the installed plugin's extra release channels. The set cannot be empty, and a channel may be switched on before any release is published on it. Each channel is named once.",
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    isArray: true,
    minItems: 1,
    uniqueItems: true,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @ArrayNotEmpty({ message: i18nValidationMessage('validation.arrayNotEmpty') })
  @ArrayUnique({ message: i18nValidationMessage('validation.arrayUnique') })
  @IsEnum(PluginReleaseChannel, { each: true, message: i18nValidationMessage('validation.each.isEnum') })
  pluginReleaseChannels?: PluginReleaseChannel[];
}
