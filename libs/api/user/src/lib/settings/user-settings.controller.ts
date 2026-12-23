import { Action, ResourceType } from '@bge/database';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { Body, Controller, Get, Patch, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { UpdateUserSettingsDto } from '../dto/update-user-settings.dto';
import { UserSettingsEnvelopeDto } from '../dto/user-settings.response';
import { UserSettingsErrorCode, UserSettingsService } from './user-settings.service';
import type { UserSettingsEnvelope } from './user-settings.view';

/** The caller's own settings (#725). No route here names another user. */
@ApiTags('users')
@UseGuards(PoliciesGuard)
@Controller('users')
export class UserSettingsController {
  constructor(private readonly userSettingsService: UserSettingsService) {}

  @ApiOperation({
    summary: "Read the caller's own settings",
    description:
      '`settings` holds the caller’s settings, each at its default until it is changed. `limits` holds the ' +
      "server's invite policies: a setting looser than its limit is stored, and the stricter of the two applies.",
  })
  @ApiResponse({ status: Http.Ok, type: UserSettingsEnvelopeDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.UserPreferences))
  @Get('me/settings')
  getOwn(): Promise<UserSettingsEnvelope> {
    return this.userSettingsService.getOwn();
  }

  @ApiOperation({
    summary: "Change the caller's own settings",
    description:
      'Every field is optional, and one left out is left as it is. An empty body answers 400. A choice looser ' +
      'than its limit is stored, and the stricter of the two applies. A new language can take up to a minute to ' +
      "show in the server's messages. Answers with all the settings.",
  })
  @ApiResponse({ status: Http.Ok, type: UserSettingsEnvelopeDto })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      `An empty body (${UserSettingsErrorCode.NothingToUpdate}), a field that fails validation, or a language: ` +
      `${UserSettingsErrorCode.LanguageInvalid} or ${UserSettingsErrorCode.LanguageUnknown}`,
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  // Read too: the answer carries the settings.
  @CheckPolicies(
    (ability) =>
      ability.can(Action.update, ResourceType.UserPreferences) &&
      ability.can(Action.read, ResourceType.UserPreferences),
  )
  @Patch('me/settings')
  updateOwn(@Body() dto: UpdateUserSettingsDto): Promise<UserSettingsEnvelope> {
    return this.userSettingsService.updateOwn(dto);
  }
}
