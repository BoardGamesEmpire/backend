import type { NotificationTarget } from '@bge/notifications-service';
import { ApiExtraModels, ApiProperty, ApiPropertyOptional, getSchemaPath } from '@nestjs/swagger';

/**
 * OpenAPI models for the rows the history and the unread list return (#1608).
 * A message's `t()` markers are text by the time the response leaves the api,
 * so they are strings here.
 */

type TargetOf<Kind extends NotificationTarget['kind']> = Extract<NotificationTarget, { kind: Kind }>;

export class NotificationMessageDto {
  @ApiProperty({
    description:
      "What the notification says: plain text in the reader's language. It states no times; format those from " +
      '`payload`.',
    example: 'Robin invited you to Friday game night',
  })
  title!: string;

  @ApiPropertyOptional({ description: 'More about it, also plain text. Left out when there is none.' })
  body?: string;
}

export class GameNotificationTargetDto implements TargetOf<'game'> {
  @ApiProperty({ enum: ['game'], description: 'Opens a game.' })
  kind!: 'game';

  @ApiProperty()
  gameId!: string;
}

export class EventNotificationTargetDto implements TargetOf<'event'> {
  @ApiProperty({ enum: ['event'], description: 'Opens an event.' })
  kind!: 'event';

  @ApiProperty()
  eventId!: string;

  @ApiPropertyOptional({ description: 'The occurrence of the event it is about. Left out when it is about none.' })
  occurrenceId?: string;

  @ApiPropertyOptional({ description: "The nomination it is about, on the event. Left out when it's about none." })
  nominationId?: string;
}

export class HouseholdNotificationTargetDto implements TargetOf<'household'> {
  @ApiProperty({ enum: ['household'], description: 'Opens a household.' })
  kind!: 'household';

  @ApiProperty()
  householdId!: string;
}

export class HouseholdInvitesNotificationTargetDto implements TargetOf<'householdInvites'> {
  @ApiProperty({ enum: ['householdInvites'], description: "Opens a household's invites." })
  kind!: 'householdInvites';

  @ApiProperty()
  householdId!: string;

  @ApiProperty({ description: 'The invite it is about.' })
  inviteId!: string;
}

export class ReceivedInviteNotificationTargetDto implements TargetOf<'receivedInvite'> {
  @ApiProperty({ enum: ['receivedInvite'], description: 'Opens an invite the reader received.' })
  kind!: 'receivedInvite';

  @ApiProperty()
  inviteId!: string;

  @ApiPropertyOptional({ description: 'The event the invite is to. Left out when it is to a household.' })
  eventId?: string;

  @ApiPropertyOptional({ description: 'The household the invite is to. Left out when it is to an event.' })
  householdId?: string;
}

export class ImportBatchNotificationTargetDto implements TargetOf<'importBatch'> {
  @ApiProperty({ enum: ['importBatch'], description: 'Opens an import batch.' })
  kind!: 'importBatch';

  @ApiProperty()
  batchId!: string;
}

export class DataGatewayNotificationTargetDto implements TargetOf<'dataGateway'> {
  @ApiProperty({ enum: ['dataGateway'], description: 'Opens a DataGateway.' })
  kind!: 'dataGateway';

  @ApiProperty()
  gatewayId!: string;
}

/** Every kind of target and its model. A kind missing here, or one too many, fails `tsc`. */
const TARGET_MODELS: { readonly [K in NotificationTarget['kind']]: new () => TargetOf<K> } = {
  game: GameNotificationTargetDto,
  event: EventNotificationTargetDto,
  household: HouseholdNotificationTargetDto,
  householdInvites: HouseholdInvitesNotificationTargetDto,
  receivedInvite: ReceivedInviteNotificationTargetDto,
  importBatch: ImportBatchNotificationTargetDto,
  dataGateway: DataGatewayNotificationTargetDto,
};

/** A notification as the unread list returns it. */
@ApiExtraModels(...Object.values(TARGET_MODELS))
export class UnreadNotificationRowDto {
  @ApiProperty()
  id!: string;

  // Not an enum: it widens with every release, and #1604 adds types that
  // aren't in the database's enum.
  @ApiProperty({
    description: "What kind of notification it is. Expect types you don't know: show their `message` as any other.",
    example: 'EventInviteReceived',
  })
  type!: string;

  @ApiProperty({ type: NotificationMessageDto, description: 'What the notification says.' })
  message!: NotificationMessageDto;

  @ApiPropertyOptional({
    description:
      'What the notification is about, for a client to open. Left out when there is nothing to open. A `kind` you ' +
      "don't know opens nothing; a field you don't know is ignored, and the rest still opens.",
    oneOf: Object.values(TARGET_MODELS).map((model) => ({ $ref: getSchemaPath(model) })),
    discriminator: {
      propertyName: 'kind',
      mapping: Object.fromEntries(Object.entries(TARGET_MODELS).map(([kind, model]) => [kind, getSchemaPath(model)])),
    },
  })
  target?:
    | GameNotificationTargetDto
    | EventNotificationTargetDto
    | HouseholdNotificationTargetDto
    | HouseholdInvitesNotificationTargetDto
    | ReceivedInviteNotificationTargetDto
    | ImportBatchNotificationTargetDto
    | DataGatewayNotificationTargetDto;

  @ApiProperty({ description: 'Whether the reader has marked it read.' })
  read!: boolean;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    description:
      'The details behind the message. Its fields depend on `type`. Null only on a row stored without them, such as ' +
      'one another version of the server wrote.',
  })
  payload!: Record<string, unknown> | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

/** A notification as the history returns it: read and unread alike. */
export class NotificationRowDto extends UnreadNotificationRowDto {
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the reader marked it read; null while it is unread.',
  })
  readAt!: Date | null;
}
