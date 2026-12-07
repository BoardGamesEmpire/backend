import { GatewayCoordinatorClientService } from '@bge/coordinator';
import { Action, ResourceType } from '@bge/database';
import type { GatewayRefusalReason } from '@bge/gateway-registry';
import { remoteConnectionOptions } from '@bge/gateway-registry';
import { t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { DefaultPaginationQueryDto, paginated, PaginatedResponseDto } from '@bge/shared';
import { ConnectGatewayRequest, DisconnectGatewayRequest } from '@boardgamesempire/proto-gateway';
import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Logger,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiExtraModels,
  ApiOperation,
  ApiResponse,
  ApiSecurity,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from, of } from 'rxjs';
import { catchError, concatMap, map, tap } from 'rxjs/operators';
import { DataGatewayService } from './data-gateway.service';
import type { DataGatewayWithSections } from './data-gateway.view';
import { toDataGatewayView } from './data-gateway.view';
import type { GatewayCallFailureCode } from './dto';
import {
  CreateDataGatewayDto,
  DataGatewayConnectAnswerDto,
  DataGatewayDisconnectAnswerDto,
  DataGatewayEnvelopeDto,
  DataGatewayInterviewAnswerDto,
  DataGatewayResponseDto,
  UpdateDataGatewayDto,
} from './dto';

const PaginatedDataGatewaysResponse = PaginatedResponseDto(DataGatewayResponseDto, 'dataGateways');

/**
 * The answer for a plugin DataGateway the gateway registry refused, when the
 * admin can fix its reason: switch the plugin on or reinstall it, or restart
 * the coordinator (#1083). Any other reason gets the caller's generic copy.
 */
function refusedPluginAnswer(reason: string | undefined) {
  switch (reason) {
    case 'plugin_not_served' satisfies GatewayRefusalReason:
      return {
        success: false,
        message: t('errors.data_gateway.plugin_not_served'),
        code: 'DATA_GATEWAY_PLUGIN_NOT_SERVED' satisfies GatewayCallFailureCode,
      };
    case 'plugin_not_loaded' satisfies GatewayRefusalReason:
      return {
        success: false,
        message: t('errors.data_gateway.plugin_not_loaded'),
        code: 'DATA_GATEWAY_PLUGIN_NOT_LOADED' satisfies GatewayCallFailureCode,
      };
    default:
      return undefined;
  }
}

@ApiBearerAuth()
@ApiSecurity('api_key')
@UseGuards(PoliciesGuard)
@ApiTags('data-gateways')
@Controller('data-gateways')
export class DataGatewayController {
  private readonly logger = new Logger(DataGatewayController.name);

  constructor(
    private readonly dataGatewayService: DataGatewayService,
    private readonly coordinator: GatewayCoordinatorClientService,
  ) {}

  @ApiOperation({
    summary: 'List configured DataGateways',
    description:
      'Alphabetical by name. Paginated: `?page=` (1-based) and `?limit=`, with a `pagination` envelope ' +
      'carrying `total`, `totalPages` and `hasMore`. See #230. Rows carry no stored credentials (#753).',
  })
  @ApiResponse({ status: Http.Ok, type: PaginatedDataGatewaysResponse })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.DataGateway))
  @Get()
  getAll(@Query() pagination: DefaultPaginationQueryDto) {
    return from(this.dataGatewayService.getAll(pagination)).pipe(
      map((page) =>
        paginated(
          'dataGateways',
          { rows: page.rows.map(toDataGatewayView), total: page.total },
          pagination,
          ResourceType.DataGateway,
        ),
      ),
    );
  }

  @ApiResponse({ status: Http.Ok, type: DataGatewayEnvelopeDto })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.DataGateway))
  @Get(':id')
  getById(@Param('id') id: string) {
    return from(this.dataGatewayService.getById(id)).pipe(
      map((dataGateway) => ({ dataGateway: toDataGatewayView(dataGateway) })),
    );
  }

  @ApiOperation({
    summary: 'Add a remote DataGateway',
    description:
      'Creates a remote DataGateway, reached through its connection fields, and connects it unless created ' +
      "disabled. A plugin DataGateway's row comes from installing its plugin, never from this route (#1083).",
  })
  @ApiResponse({ status: Http.Created, type: DataGatewayConnectAnswerDto })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.DataGateway))
  @Post()
  create(@Body() createDataGatewayDto: CreateDataGatewayDto) {
    return from(this.dataGatewayService.create(createDataGatewayDto)).pipe(
      tap((gateway: DataGatewayWithSections) => this.logger.log(`Created DataGateway with name: ${gateway.name}`)),
      concatMap((gateway) =>
        gateway.enabled
          ? this.connectToGateway(gateway, Action.create)
          : of({
              dataGateway: toDataGatewayView(gateway),
              connection_response: null,
              connection_attempt: false,
            }),
      ),
    );
  }

  @ApiOperation({
    summary: 'Change a DataGateway',
    description:
      "A plugin DataGateway's row may be renamed, described, enabled and disabled, but has no connection fields " +
      'to set: `connectionUrl`, `connectionPort`, `authType` and `authParameters` are refused on it, null ' +
      "included. A remote DataGateway's address, port and authentication type can't be cleared (#1083).",
  })
  @ApiExtraModels(DataGatewayConnectAnswerDto, DataGatewayDisconnectAnswerDto)
  @ApiResponse({
    status: Http.Ok,
    description:
      'The connect answer when `enabled` is true, the disconnect answer when false, and either with no attempt otherwise',
    schema: {
      oneOf: [
        { $ref: getSchemaPath(DataGatewayConnectAnswerDto) },
        { $ref: getSchemaPath(DataGatewayDisconnectAnswerDto) },
      ],
    },
  })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.UnprocessableEntity,
    description:
      "A connection field on a plugin DataGateway's row (code DATA_GATEWAY_PLUGIN_CONNECTION_FIELDS), or null " +
      "for a remote DataGateway's address, port or authentication type (code DATA_GATEWAY_CONNECTION_FIELD_REQUIRED)",
  })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.DataGateway))
  @Patch(':id')
  update(@Param('id') id: string, @Body() updateDataGatewayDto: UpdateDataGatewayDto) {
    return from(this.dataGatewayService.update(id, updateDataGatewayDto)).pipe(
      tap((gateway: DataGatewayWithSections) => this.logger.log(`Updated DataGateway with ID: ${gateway.id}`)),
      concatMap((gateway) => {
        if (updateDataGatewayDto.enabled === undefined) {
          return of({
            dataGateway: toDataGatewayView(gateway),
            connection_response: null,
            connection_attempt: false,
          });
        }

        return updateDataGatewayDto.enabled
          ? this.connectToGateway(gateway, Action.update)
          : this.disconnectFromGateway(gateway);
      }),
    );
  }

  @ApiOperation({
    summary: 'Delete a remote DataGateway',
    description:
      "A plugin DataGateway's row is refused, before and after its plugin is uninstalled: uninstalling disables " +
      'the row and keeps it, so the games imported through it keep their source (#1083).',
  })
  @ApiResponse({ status: Http.Ok, type: DataGatewayDisconnectAnswerDto })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  @ApiResponse({
    status: Http.Conflict,
    description: "A plugin DataGateway's row, which can't be deleted (code DATA_GATEWAY_PLUGIN_ROW_DELETE)",
  })
  @CheckPolicies((ability) => ability.can(Action.delete, ResourceType.DataGateway))
  @Delete(':id')
  delete(@Param('id') id: string) {
    return from(this.dataGatewayService.delete(id)).pipe(
      tap((gateway: DataGatewayWithSections) => this.logger.log(`Deleted DataGateway with ID: ${gateway.id}`)),
      concatMap((gateway) =>
        gateway.enabled
          ? this.disconnectFromGateway(gateway)
          : of({
              dataGateway: toDataGatewayView(gateway),
              disconnection_response: null,
              disconnection_attempt: false,
            }),
      ),
    );
  }

  @ApiOperation({
    summary: 'Enable and connect a DataGateway',
    description:
      'Enables the DataGateway, then asks the coordinator for it: a remote DataGateway is connected through its ' +
      'connection fields, and a plugin DataGateway, whose driver the coordinator builds itself, is interviewed. ' +
      'Either way the answer carries the row read again and the outcome as `connection_response`, with generic ' +
      "copy on a failure, never the coordinator's error, unless a `code` names a cause the admin can fix (#1083).",
  })
  @ApiResponse({ status: Http.Created, type: DataGatewayConnectAnswerDto })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.DataGateway))
  @Post(':id/connect')
  connect(@Param('id') id: string) {
    return from(this.dataGatewayService.update(id, { enabled: true })).pipe(
      concatMap((gateway: DataGatewayWithSections) => this.connectToGateway(gateway, Action.update)),
    );
  }

  @ApiOperation({
    summary: 'Interview a DataGateway now',
    description:
      'However recent its answers. Waits for the interview, and the call has no deadline yet (#722). Answers with ' +
      'the row read again, so `interview` shows the result. A failed interview is recorded on the row, and the ' +
      "answer carries generic copy, never the coordinator's error, unless a `code` names a cause the admin can " +
      "fix, such as a plugin DataGateway's plugin that isn't served or loaded (#1083).",
  })
  @ApiResponse({ status: Http.Ok, type: DataGatewayInterviewAnswerDto })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: 'No such DataGateway, or it was deleted' })
  @ApiResponse({ status: Http.Conflict, description: 'The DataGateway is disabled' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.DataGateway))
  @HttpCode(Http.Ok)
  @Post(':id/interview')
  interview(@Param('id') id: string) {
    // Found and read again under update, the route's own action.
    return from(this.dataGatewayService.getById(id, Action.update)).pipe(
      concatMap((gateway) => {
        // The registry refuses a disabled DataGateway too, but saying so here
        // gives the admin the reason rather than a generic failure.
        if (!gateway.enabled) {
          throw new ConflictException(t('errors.data_gateway.disabled', { id }));
        }

        return this.reinterviewGateway(id);
      }),
      // Read again whatever the outcome: a failure is recorded on the row too.
      concatMap((interview_response) =>
        from(this.dataGatewayService.getById(id, Action.update)).pipe(
          map((gateway) => ({
            dataGateway: toDataGatewayView(gateway),
            interview_attempt: true as const,
            interview_response,
          })),
        ),
      ),
    );
  }

  private reinterviewGateway(gatewayId: string) {
    // As on connect, the coordinator's error stays in the server log.
    const failed = () => ({ success: false, message: t('errors.data_gateway.interview_failed') });

    return this.coordinator.reinterviewGateway({ gatewayId }).pipe(
      map((response) => {
        if (!response.success) {
          this.logger.error(
            `Coordinator could not interview gateway ${gatewayId}: ${response.error ?? 'No additional info'}`,
          );
          // A plugin DataGateway the gateway registry refused gets copy that
          // names the admin's fix, which differs by the reason (#1083).
          return refusedPluginAnswer(response.refusalReason) ?? failed();
        }

        return { success: true };
      }),
      catchError((error) => {
        logFailure(this.logger, `Error interviewing gateway ${gatewayId}`, error);
        return of(failed());
      }),
    );
  }

  private connectToGateway(gateway: DataGatewayWithSections, write: Action) {
    // A plugin DataGateway's row has no connection fields to send: the
    // coordinator builds its driver itself, so it is only asked to interview
    // it (#1083).
    const attempt = gateway.pluginId === null ? this.connectRemote(gateway) : this.reinterviewGateway(gateway.id);

    return attempt.pipe(
      // Connecting waits for a first interview, and the row records how it
      // went, so it's read again whatever the outcome. It's read under the
      // write that came before, so a key that may write but not read sees it.
      concatMap((connection_response) =>
        from(this.dataGatewayService.getById(gateway.id, write)).pipe(
          map((row) => ({ dataGateway: toDataGatewayView(row), connection_response, connection_attempt: true })),
        ),
      ),
    );
  }

  /** Asks the coordinator to connect the remote DataGateway its row describes. */
  private connectRemote(gateway: DataGatewayWithSections) {
    // Log the coordinator's error server-side, whether it answers with one or
    // the call itself fails, but never surface it to the client — return a
    // generic, translated message instead (§6).
    const failed = () => ({ success: false, message: t('errors.data_gateway.connect_failed') });

    // The database holds a remote row to all three (#1083); the types can't.
    const options = remoteConnectionOptions(gateway);
    if (!options) {
      this.logger.error(`Remote DataGateway ${gateway.id} has no connection settings to connect with`);
      return of(failed());
    }

    const request: ConnectGatewayRequest = {
      gatewayId: options.gatewayId,
      connectionUrl: options.connectionUrl,
      connectionPort: options.connectionPort,
      authType: options.authType,
      authParametersJson: JSON.stringify(options.authParameters || {}),
    };

    return this.coordinator.connectGateway(request).pipe(
      map((response) => {
        if (!response.success) {
          this.logger.error(
            `Coordinator could not connect gateway ${gateway.id}: ${response.error ?? 'No additional info'}`,
          );
          return failed();
        }

        this.logger.log(`Connect gateway response for ${gateway.id}: ${JSON.stringify(response)}`);
        return response;
      }),
      catchError((error) => {
        logFailure(this.logger, `Error connecting to gateway ${gateway.id}`, error);
        return of(failed());
      }),
    );
  }

  @ApiResponse({ status: Http.Created, type: DataGatewayDisconnectAnswerDto })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.DataGateway))
  @Post(':id/disconnect')
  disconnect(@Param('id') id: string) {
    return from(this.dataGatewayService.update(id, { enabled: false })).pipe(
      concatMap((gateway: DataGatewayWithSections) => this.disconnectFromGateway(gateway)),
    );
  }

  private disconnectFromGateway(gateway: DataGatewayWithSections) {
    const request: DisconnectGatewayRequest = {
      gatewayId: gateway.id,
    };

    // As on connect, the coordinator's error stays in the server log (§6).
    const failedAnswer = () => ({
      dataGateway: toDataGatewayView(gateway),
      disconnection_response: { success: false, message: t('errors.data_gateway.disconnect_failed') },
      disconnection_attempt: true,
    });

    return this.coordinator.disconnectGateway(request).pipe(
      map((response) => {
        if (!response.success) {
          this.logger.error(
            `Coordinator could not disconnect gateway ${gateway.id}: ${response.error ?? 'No additional info'}`,
          );
          return failedAnswer();
        }

        this.logger.log(`Disconnect gateway response for ${gateway.id}: ${JSON.stringify(response)}`);
        return {
          dataGateway: toDataGatewayView(gateway),
          disconnection_response: response,
          disconnection_attempt: true,
        };
      }),
      catchError((error) => {
        logFailure(this.logger, `Error disconnecting from gateway ${gateway.id}`, error);
        return of(failedAnswer());
      }),
    );
  }
}
