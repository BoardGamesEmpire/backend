import { Action, ResourceType } from '@bge/database';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { Body, Controller, Delete, Get, HttpCode, Put, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { DeleteHomeLayoutQuery } from './dto/delete-home-layout.query';
import { OwnHomeLayoutResponseDto, PutOwnHomeLayoutResponseDto } from './dto/home-layout-response.dto';
import { PutHomeLayoutDto } from './dto/put-home-layout.dto';
import { parseHomeLayoutEntries } from './home-layout-entries';
import { HomeLayoutErrorCode } from './home-layout.constants';
import { toHomeLayoutView, viewOfLayout } from './home-layout.view';
import { UserHomeLayoutService } from './user-home-layout.service';

const CHANGED = `The layout changed since the client last read it (code ${HomeLayoutErrorCode.Changed}); \`current\` holds it as it stands, or null`;

/**
 * The caller's own home layout (#1830): which home sections their home page
 * shows, and in what order. Kept out of the response cache: a client reads it
 * back after a save.
 */
@ApiTags('home-layout')
@UseGuards(PoliciesGuard)
@Controller('users')
export class UserHomeLayoutController {
  constructor(private readonly userHomeLayoutService: UserHomeLayoutService) {}

  @ApiOperation({
    summary: "Read the caller's home layout and the default",
    description:
      '`layout` is the caller’s own home layout, or null when they follow the default. `default` is the default ' +
      'home layout, or null when no server admin has designed one and the app’s built-in order ' +
      'applies.',
  })
  @ApiResponse({ status: Http.Ok, type: OwnHomeLayoutResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.UserHomeLayout))
  @Get('me/home-layout')
  async getOwn(): Promise<OwnHomeLayoutResponseDto> {
    const own = await this.userHomeLayoutService.getOwn();

    return { default: toHomeLayoutView(own.default), layout: toHomeLayoutView(own.layout) };
  }

  @ApiOperation({
    summary: "Save the caller's home layout",
    description:
      'Replaces the whole layout. Send `baseVersion` as the `version` last read, or null when the caller has no ' +
      'layout. Entries equal to the saved ones answer 200 with the saved layout, whatever `baseVersion` says.',
  })
  @ApiResponse({ status: Http.Ok, type: PutOwnHomeLayoutResponseDto })
  @ApiResponse({ status: Http.BadRequest, description: 'A layout that fails a check; each check has its own code' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.Conflict, description: CHANGED })
  // Read too: the answer, a 200 or a 409, carries the layout, and the write
  // reads the row under the read conditions first (#1830).
  @CheckPolicies(
    (ability) =>
      ability.can(Action.update, ResourceType.UserHomeLayout) && ability.can(Action.read, ResourceType.UserHomeLayout),
  )
  @Put('me/home-layout')
  async replaceOwn(@Body() dto: PutHomeLayoutDto): Promise<PutOwnHomeLayoutResponseDto> {
    const entries = parseHomeLayoutEntries(dto.entries, 'own');

    return { layout: viewOfLayout(await this.userHomeLayoutService.replaceOwn(entries, dto.baseVersion)) };
  }

  @ApiOperation({
    summary: 'Go back to the default home layout',
    description:
      'Removes the caller’s own home layout, so they follow the default as it changes. No layout saved answers 204.',
  })
  @ApiResponse({ status: Http.NoContent, description: 'Removed, or there was none' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.Conflict, description: CHANGED })
  // Read too: a 409 carries the layout, and the removal reads the row under
  // the read conditions first, so without read it would find nothing and
  // answer 204 with the layout still stored (#1830).
  @CheckPolicies(
    (ability) =>
      ability.can(Action.delete, ResourceType.UserHomeLayout) && ability.can(Action.read, ResourceType.UserHomeLayout),
  )
  @HttpCode(Http.NoContent)
  @Delete('me/home-layout')
  async removeOwn(@Query() query: DeleteHomeLayoutQuery): Promise<void> {
    await this.userHomeLayoutService.removeOwn(query.baseVersion);
  }
}
