import { PluginCategory } from '@bge/database';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * The core areas this server offers (#78), worked out by the server from its
 * own state and never switched by an admin.
 *
 * The contract a client reads it by:
 * - A key is present for each core area this server ships, `true` or `false`
 *   by the server's state.
 * - A client reads an absent key as `false`, so an older server that predates
 *   an area is read correctly by a newer client.
 * - Keys are the glossary's nouns in the plural.
 */
export class ServerCoreAreasDto {
  @ApiProperty({
    description:
      'Households: trust groups of any size whose members share their games and plan play together. ' +
      'Living together is not required.',
    example: true,
  })
  households!: boolean;

  @ApiProperty({ description: 'Events: gatherings to play games, such as a game night.', example: true })
  events!: boolean;

  @ApiProperty({
    description: 'Friendships: users sending friend requests, and sharing with the friends who accept them.',
    example: true,
  })
  friendships!: boolean;
}

/** A plugin running on this server at server scope (#78). */
export class RunningServerPluginDto {
  @ApiProperty({ description: "The plugin's unique slug", example: 'boardgamesempire.data-gateway-boardgamegeek' })
  slug!: string;

  @ApiProperty({
    enum: PluginCategory,
    enumName: 'PluginCategory',
    description: 'The plugin category: the kind of extension point the plugin fills',
  })
  category!: PluginCategory;

  @ApiProperty({
    description:
      "The plugin's display name in the request's language, or in the server's default language " +
      'when the plugin does not provide that one',
    example: 'BoardGameGeek',
  })
  displayName!: string;
}

/** Who receives analytics events from this server, as a user is asked to agree to it (#49). */
export class AnalyticsRecipientDto {
  @ApiProperty({
    description:
      'Opaque id to record consent against and to name in `POST /api/analytics/events`. A recipient whose id ' +
      'has changed sends somewhere else, so consent must be asked for again.',
    example: '9f2b6c1e4a7d4f0f8c3b5a2e1d9c8b7a',
  })
  id!: string;

  @ApiProperty({
    description:
      "The recipient's display name in the request's language, or in the server's default language when the " +
      'plugin does not provide that one',
    example: 'PostHog',
  })
  displayName!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "The privacy policy of whoever receives the data, not this server's. Null when that is the server's own " +
      "operator, and the server's own privacy policy then applies.",
    example: 'https://example.org/privacy',
  })
  recipientPrivacyPolicyUrl!: string | null;
}

/**
 * Signed-in server discovery (#78): what a server tells a signed-in client
 * about itself beyond the bge-identity document at `/.well-known/bge-identity`.
 * Keys are camelCase, like the rest of the API.
 */
export class ServerDiscoveryDto {
  /**
   * Schema version of this document, versioned apart from the bge-identity
   * document. Clients parse known fields and ignore unknown ones; bumped only
   * on a breaking shape change.
   */
  @ApiProperty({ description: 'Schema version of this document', example: 1 })
  discoverySchemaVersion!: number;

  @ApiPropertyOptional({
    description:
      'The version of Board Games Empire this server runs, for a client to show beside its own, so that a bug ' +
      'report can quote both. Left out for an anonymous user, and by a build from before the first release, which ' +
      'has no version to report.',
    example: '0.4.1',
  })
  serverVersion?: string;

  @ApiProperty({
    type: ServerCoreAreasDto,
    description: 'The core areas this server offers. A client reads a missing key as not offered.',
  })
  coreAreas!: ServerCoreAreasDto;

  @ApiProperty({
    type: [RunningServerPluginDto],
    description: 'The plugins running on this server at server scope, ordered by slug',
  })
  serverPlugins!: RunningServerPluginDto[];

  @ApiPropertyOptional({
    type: [AnalyticsRecipientDto],
    description:
      'Who receives analytics events from this server, ordered by plugin slug. Left out when there is nobody, ' +
      'and a client reads a missing key as analytics off.',
  })
  analyticsRecipients?: AnalyticsRecipientDto[];
}
