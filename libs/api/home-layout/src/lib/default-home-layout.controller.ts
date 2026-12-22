import { Action, ResourceType } from '@bge/database';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { Body, Controller, Delete, Get, HttpCode, Put, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { DefaultHomeLayoutService } from './default-home-layout.service';
import { DeleteHomeLayoutQuery } from './dto/delete-home-layout.query';
import { DefaultHomeLayoutResponseDto, PutDefaultHomeLayoutResponseDto } from './dto/home-layout-response.dto';
import { PutHomeLayoutDto } from './dto/put-home-layout.dto';
import { parseHomeLayoutEntries } from './home-layout-entries';
import { HomeLayoutErrorCode } from './home-layout.constants';
import { toHomeLayoutView, viewOfLayout } from './home-layout.view';

const CHANGED = `The default changed since the client last read it (code ${HomeLayoutErrorCode.Changed}); \`current\` holds it as it stands, or null`;

/**
 * The default home layout (#1830): the home page users see until they
 * choose their own. Any signed-in user reads it. The class carries no guard,
 * so each write binds `PoliciesGuard` with its `CheckPolicies`, as the privacy
 * policy's do. Kept out of the response cache: a server admin reads it back
 * after a save.
 */
@ApiTags('home-layout')
@Controller('home-layout')
export class DefaultHomeLayoutController {
  constructor(private readonly defaultHomeLayoutService: DefaultHomeLayoutService) {}

  @ApiOperation({
    summary: 'Read the default home layout',
    description:
      'Any signed-in user may read it, an anonymous user included. `default` is null when no server admin has designed one, and the app’s ' +
      'built-in order applies.',
  })
  @ApiResponse({ status: Http.Ok, type: DefaultHomeLayoutResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @Get('default')
  async read(): Promise<DefaultHomeLayoutResponseDto> {
    return { default: toHomeLayoutView(await this.defaultHomeLayoutService.read()) };
  }

  @ApiOperation({
    summary: 'Save the default home layout',
    description:
      'Replaces the whole default. Send `baseVersion` as the `version` last read, or null when there is no ' +
      'default. Needs `manage:default_home_layout`, which server admins hold. Each change is audited.',
  })
  @ApiResponse({ status: Http.Ok, type: PutDefaultHomeLayoutResponseDto })
  @ApiResponse({ status: Http.BadRequest, description: 'A layout that fails a check; each check has its own code' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.Conflict, description: CHANGED })
  @UseGuards(PoliciesGuard)
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.DefaultHomeLayout))
  @Put('default')
  async replace(@Body() dto: PutHomeLayoutDto): Promise<PutDefaultHomeLayoutResponseDto> {
    const entries = parseHomeLayoutEntries(dto.entries, 'default');

    return { default: viewOfLayout(await this.defaultHomeLayoutService.replace(entries, dto.baseVersion)) };
  }

  @ApiOperation({
    summary: 'Remove the default home layout',
    description:
      'Clients then use the app’s built-in order. No default saved answers 204. Needs ' +
      '`manage:default_home_layout`. Each removal is audited.',
  })
  @ApiResponse({ status: Http.NoContent, description: 'Removed, or there was none' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.Conflict, description: CHANGED })
  @UseGuards(PoliciesGuard)
  @CheckPolicies((ability) => ability.can(Action.manage, ResourceType.DefaultHomeLayout))
  @HttpCode(Http.NoContent)
  @Delete('default')
  async remove(@Query() query: DeleteHomeLayoutQuery): Promise<void> {
    await this.defaultHomeLayoutService.remove(query.baseVersion);
  }
}
