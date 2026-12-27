import {
  AuthType,
  ContentFormat,
  ContentType,
  DataGatewayCapability,
  DataGatewayInterviewFailure,
  DataGatewaySectionFailure,
  GameType,
  LanguageCodeFormat,
  PlatformType,
  SearchFilterAxis,
  Upstream,
} from '@bge/database';
import { ApiProperty } from '@nestjs/swagger';
import type {
  DataGatewayInterviewFailureView,
  DataGatewayInterviewStatus,
  DataGatewaySectionView,
  DataGatewayView,
} from '../data-gateway.view';

/**
 * OpenAPI models for a DataGateway row as the admin routes return it (#402,
 * #715). Each class `implements` the runtime shape from `data-gateway.view.ts`,
 * so a field added to the view and left out here is a compile error, not a
 * silent gap in the generated client.
 */

class DataGatewayInterviewFailureDto implements DataGatewayInterviewFailureView {
  @ApiProperty({ enum: DataGatewayInterviewFailure, enumName: 'DataGatewayInterviewFailure' })
  code!: DataGatewayInterviewFailure;

  @ApiProperty()
  at!: Date;
}

class DataGatewayInterviewStatusDto implements DataGatewayInterviewStatus {
  @ApiProperty({ description: "Whether an interview has ever succeeded. The DataGateway isn't used until one has." })
  interviewed!: boolean;

  @ApiProperty({ type: Date, nullable: true })
  firstInterviewedAt!: Date | null;

  @ApiProperty({ type: Date, nullable: true, description: 'The last interview that succeeded' })
  lastInterviewedAt!: Date | null;

  @ApiProperty({
    type: DataGatewayInterviewFailureDto,
    nullable: true,
    description:
      'The last failure, only while it is current: null once a later interview succeeded. The raw error is ' +
      'only logged.',
  })
  failure!: DataGatewayInterviewFailureDto | null;
}

class DataGatewaySectionFailureDto implements NonNullable<DataGatewaySectionView['failure']> {
  @ApiProperty({
    enum: DataGatewaySectionFailure,
    enumName: 'DataGatewaySectionFailure',
    description:
      'ListUnsupported: the DataGateway answered that it does not serve the list. ListFailed: the list call failed ' +
      'in some other way. LinkFailed: the server could not write the links.',
  })
  code!: DataGatewaySectionFailure;

  @ApiProperty({ description: "When the section's job failed its last attempt" })
  at!: Date;
}

/** One list job's section: a vocabulary the DataGateway lists, loaded after each interview (#718). */
class DataGatewaySectionDto implements DataGatewaySectionView {
  @ApiProperty({
    enum: DataGatewayCapability,
    enumName: 'DataGatewayCapability',
    description: 'The list the section loads: ListLanguages, ListPlatforms, ListCategories or ListMechanics',
  })
  capability!: DataGatewayCapability;

  @ApiProperty({ type: Date, nullable: true, description: 'The last time the section loaded' })
  lastLoadedAt!: Date | null;

  @ApiProperty({
    type: DataGatewaySectionFailureDto,
    nullable: true,
    description:
      'The last failure, only while it is current: null once a later load succeeded. The raw error is only logged.',
  })
  failure!: DataGatewaySectionFailureDto | null;
}

export class DataGatewayResponseDto implements DataGatewayView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  description!: string | null;

  @ApiProperty({ type: String, nullable: true })
  messageContext!: string | null;

  @ApiProperty({ type: String, nullable: true })
  iconUrl!: string | null;

  @ApiProperty({ type: String, nullable: true })
  logoUrl!: string | null;

  @ApiProperty({ type: String, nullable: true })
  websiteUrl!: string | null;

  @ApiProperty({ type: String, nullable: true })
  apiBaseUrl!: string | null;

  @ApiProperty({ type: String, nullable: true })
  apiDocumentation!: string | null;

  @ApiProperty({ type: String, nullable: true })
  apiVersion!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The plugin a plugin DataGateway belongs to. Null for a remote DataGateway (#1083).',
  })
  pluginId!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Null for a plugin DataGateway.' })
  connectionUrl!: string | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Null for a plugin DataGateway.' })
  connectionPort!: number | null;

  @ApiProperty()
  enabled!: boolean;

  @ApiProperty({ enum: AuthType, enumName: 'AuthType', nullable: true, description: 'Null for a plugin DataGateway.' })
  authType!: AuthType | null;

  @ApiProperty({
    description: 'Whether credentials are stored. The credentials themselves are never returned (#753).',
  })
  hasAuthParameters!: boolean;

  @ApiProperty()
  usageCount!: number;

  @ApiProperty({ type: Date, nullable: true })
  lastUsed!: Date | null;

  @ApiProperty({
    enum: DataGatewayCapability,
    enumName: 'DataGatewayCapability',
    isArray: true,
    description: 'What the DataGateway declared at its last interview',
  })
  capabilities!: DataGatewayCapability[];

  @ApiProperty({ enum: PlatformType, enumName: 'PlatformType', isArray: true })
  coveragePlatformTypes!: PlatformType[];

  @ApiProperty({ enum: ContentType, enumName: 'ContentType', isArray: true })
  coverageContentTypes!: ContentType[];

  @ApiProperty({ enum: GameType, enumName: 'GameType', isArray: true })
  coverageGameTypes!: GameType[];

  @ApiProperty({ enum: SearchFilterAxis, enumName: 'SearchFilterAxis', isArray: true })
  filterableAxes!: SearchFilterAxis[];

  @ApiProperty({
    enum: LanguageCodeFormat,
    enumName: 'LanguageCodeFormat',
    isArray: true,
    description: "In the DataGateway's order, most preferred first",
  })
  acceptedLanguageCodeFormats!: LanguageCodeFormat[];

  @ApiProperty({ enum: LanguageCodeFormat, enumName: 'LanguageCodeFormat', nullable: true })
  responseLanguageCodeFormat!: LanguageCodeFormat | null;

  @ApiProperty({ type: Boolean, nullable: true })
  passthroughSearchLanguage!: boolean | null;

  @ApiProperty({ enum: ContentFormat, enumName: 'ContentFormat', nullable: true })
  contentFormat!: ContentFormat | null;

  @ApiProperty({ type: String, nullable: true, description: 'The version it reported at its last interview' })
  gatewayVersion!: string | null;

  @ApiProperty({
    enum: Upstream,
    enumName: 'Upstream',
    nullable: true,
    description: "The upstream it declared at its last interview; null for none, or one the server doesn't know (#925)",
  })
  upstream!: Upstream | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'The most external IDs one FetchGames call takes; null unless it declares FetchGames (#925)',
  })
  fetchGamesMaxIds!: number | null;

  @ApiProperty({
    enum: DataGatewayCapability,
    enumName: 'DataGatewayCapability',
    isArray: true,
    description: "Capabilities an admin switched off. The server doesn't route them, and no interview changes this.",
  })
  disabledCapabilities!: DataGatewayCapability[];

  @ApiProperty({ type: Date, nullable: true })
  firstInterviewedAt!: Date | null;

  @ApiProperty({ type: Date, nullable: true })
  lastInterviewedAt!: Date | null;

  @ApiProperty({ type: Date, nullable: true, description: 'Kept after a later success; read `interview.failure`' })
  lastInterviewFailedAt!: Date | null;

  @ApiProperty({
    enum: DataGatewayInterviewFailure,
    enumName: 'DataGatewayInterviewFailure',
    nullable: true,
    description: 'Kept after a later success; read `interview.failure`',
  })
  lastInterviewFailure!: DataGatewayInterviewFailure | null;

  @ApiProperty({ type: DataGatewayInterviewStatusDto })
  interview!: DataGatewayInterviewStatusDto;

  @ApiProperty({
    type: DataGatewaySectionDto,
    isArray: true,
    description:
      'Each list job that has run since an interview, one per list the DataGateway declares and no admin ' +
      'switched off, in the order they run',
  })
  sections!: DataGatewaySectionDto[];

  @ApiProperty({ type: String, nullable: true })
  createdById!: string | null;

  @ApiProperty({ type: Date, nullable: true })
  deletedAt!: Date | null;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty()
  updatedAt!: Date;
}

/** The by-id read's body: the row under `dataGateway`. */
export class DataGatewayEnvelopeDto {
  @ApiProperty({ type: DataGatewayResponseDto })
  dataGateway!: DataGatewayResponseDto;
}

/** The causes of a failed coordinator call that the admin can fix, each with its own copy (#1083). */
export const GATEWAY_CALL_FAILURE_CODES = ['DATA_GATEWAY_PLUGIN_NOT_SERVED', 'DATA_GATEWAY_PLUGIN_NOT_LOADED'] as const;

export type GatewayCallFailureCode = (typeof GATEWAY_CALL_FAILURE_CODES)[number];

/** The coordinator's answer as a client sees it. A failure carries translated copy, never the coordinator's error. */
export class GatewayCallAnswerDto {
  @ApiProperty()
  success!: boolean;

  @ApiProperty({
    required: false,
    description:
      'Present on a failure: a translated message, generic unless `code` names the cause. Never the ' +
      "coordinator's error",
  })
  message?: string;

  @ApiProperty({
    required: false,
    enum: [...GATEWAY_CALL_FAILURE_CODES],
    description:
      'Present only when the failure has a known cause the admin can fix (#1083). ' +
      "DATA_GATEWAY_PLUGIN_NOT_SERVED: the plugin DataGateway's plugin is switched off, uninstalled, failed to " +
      'load, or is no longer a data-gateway plugin. DATA_GATEWAY_PLUGIN_NOT_LOADED: its plugin is installed and ' +
      "switched on, but the coordinator hasn't loaded it. If its server settings need attention, a server admin " +
      "saves them first, or updates the plugin if its settings can't be saved; restarting the coordinator then " +
      'loads it',
  })
  code?: GatewayCallFailureCode;
}

/**
 * Create, update with `enabled: true`, and connect: the row plus the
 * coordinator's answer. A remote DataGateway is connected; a plugin
 * DataGateway, which the coordinator builds itself, is interviewed (#1083).
 */
export class DataGatewayConnectAnswerDto extends DataGatewayEnvelopeDto {
  @ApiProperty({ description: 'False when no connect was asked for, such as a DataGateway created disabled' })
  connection_attempt!: boolean;

  @ApiProperty({
    type: GatewayCallAnswerDto,
    nullable: true,
    description:
      "For a remote DataGateway, the connect's answer. For a plugin DataGateway, which has no connection to " +
      "make, the interview's answer, with the interview's generic copy on a failure unless a `code` names " +
      'a cause the admin can fix (#1083).',
  })
  connection_response!: GatewayCallAnswerDto | null;
}

/** Delete, update with `enabled: false`, and disconnect: the row plus the coordinator's disconnect answer. */
export class DataGatewayDisconnectAnswerDto extends DataGatewayEnvelopeDto {
  @ApiProperty({ description: 'False when no disconnect was asked for, such as deleting a disabled DataGateway' })
  disconnection_attempt!: boolean;

  @ApiProperty({ type: GatewayCallAnswerDto, nullable: true })
  disconnection_response!: GatewayCallAnswerDto | null;
}

/** The re-interview's answer: the row read again after the interview, and how the interview went (#715). */
export class DataGatewayInterviewAnswerDto extends DataGatewayEnvelopeDto {
  @ApiProperty({ enum: [true], description: 'Always true: the route answers 404 or 409 when it asks for nothing' })
  interview_attempt!: true;

  @ApiProperty({ type: GatewayCallAnswerDto })
  interview_response!: GatewayCallAnswerDto;
}
