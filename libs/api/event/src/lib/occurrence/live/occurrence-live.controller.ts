import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { Controller, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import {
  OCCURRENCE_LIVE_DESCRIPTION,
  OCCURRENCE_POLICY_DESCRIPTION,
} from '../constants/occurrence-descriptions.constant';
import { OPEN_WINDOW_HOURS } from '../live-state';
import { OccurrenceLiveService } from './occurrence-live.service';

/**
 * Who may open, end and reopen a date, said once for the three routes
 * (#1747).
 */
const OPEN_PERMISSION_DESCRIPTION =
  'Needs the `update:event_occurrence:open` permission, which the host, co-hosts and organizers hold. It has ' +
  'no household variant, and an event moderator doesn’t hold it (#1747).';

/**
 * The 403 the three routes answer before any refusal about the date's state,
 * so a caller who may not change it learns nothing of it (#1747).
 */
const FORBIDDEN_DESCRIPTION =
  'The actor may not open, end or reopen this date. This is answered before anything about the date’s state.';

/**
 * A host opens, ends and reopens a date of an event (#1747). The routes sit
 * beside the occurrence routes, under the same path.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('event-occurrences')
@UseGuards(PoliciesGuard)
@ApiParam({ name: 'eventId', type: String })
@Controller('events/:eventId/occurrences')
export class OccurrenceLiveController {
  constructor(private readonly liveService: OccurrenceLiveService) {}

  @ApiOperation({
    summary: 'Open a confirmed date, so it goes live',
    description:
      `A date can be opened from ${OPEN_WINDOW_HOURS.beforeStart} hours before its start until ` +
      `${OPEN_WINDOW_HOURS.afterEnd} hours after its scheduled end, and a date with no start at any time. ` +
      `${OPEN_PERMISSION_DESCRIPTION} ${OCCURRENCE_POLICY_DESCRIPTION} ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiParam({ name: 'occurrenceId', type: String })
  @ApiResponse({ status: Http.Created, description: 'Date opened' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'The event is archived (code EVENT_ARCHIVED), the date has ended and is reopened instead (code ' +
      'OCCURRENCE_ENDED), it isn’t confirmed (code OCCURRENCE_NOT_CONFIRMED, with its status as `state`), it is ' +
      'live already (code OCCURRENCE_ALREADY_LIVE), or it is outside its window (code OCCURRENCE_OPEN_TOO_EARLY, ' +
      'with `opensAt`, or OCCURRENCE_OPEN_TOO_LATE, with `closesAt`)',
  })
  @ApiResponse({ status: Http.Forbidden, description: FORBIDDEN_DESCRIPTION })
  @ApiResponse({ status: Http.NotFound, description: 'Date not found' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.EventOccurrence, 'openedAt'))
  @Post(':occurrenceId/open')
  open(@Param('eventId') eventId: string, @Param('occurrenceId') occurrenceId: string) {
    return from(this.liveService.openOccurrence(eventId, occurrenceId)).pipe(
      map((occurrence) => ({ message: t('success.occurrence.opened'), occurrence })),
    );
  }

  @ApiOperation({
    summary: 'End a live date',
    description: `${OPEN_PERMISSION_DESCRIPTION} ${OCCURRENCE_POLICY_DESCRIPTION} ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiParam({ name: 'occurrenceId', type: String })
  @ApiResponse({ status: Http.Created, description: 'Date ended' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'The event is archived (code EVENT_ARCHIVED), nobody has opened the date (code OCCURRENCE_NOT_LIVE), or it ' +
      'has ended (code OCCURRENCE_ENDED)',
  })
  @ApiResponse({ status: Http.Forbidden, description: FORBIDDEN_DESCRIPTION })
  @ApiResponse({ status: Http.NotFound, description: 'Date not found' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.EventOccurrence, 'endedAt'))
  @Post(':occurrenceId/end')
  end(@Param('eventId') eventId: string, @Param('occurrenceId') occurrenceId: string) {
    return from(this.liveService.endOccurrence(eventId, occurrenceId)).pipe(
      map((occurrence) => ({ message: t('success.occurrence.ended'), occurrence })),
    );
  }

  @ApiOperation({
    summary: 'Reopen a date that has ended',
    description:
      'A date a host ended, or one that ended on its own, goes live again, and its automatic end counts from ' +
      `the reopening. ${OPEN_PERMISSION_DESCRIPTION} ${OCCURRENCE_POLICY_DESCRIPTION} ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiParam({ name: 'occurrenceId', type: String })
  @ApiResponse({ status: Http.Created, description: 'Date reopened' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'The event is archived (code EVENT_ARCHIVED), the date isn’t confirmed (code OCCURRENCE_NOT_CONFIRMED, with ' +
      'its status as `state`), or it hasn’t ended (code OCCURRENCE_NOT_ENDED)',
  })
  @ApiResponse({ status: Http.Forbidden, description: FORBIDDEN_DESCRIPTION })
  @ApiResponse({ status: Http.NotFound, description: 'Date not found' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.EventOccurrence, 'reopenedAt'))
  @Post(':occurrenceId/reopen')
  reopen(@Param('eventId') eventId: string, @Param('occurrenceId') occurrenceId: string) {
    return from(this.liveService.reopenOccurrence(eventId, occurrenceId)).pipe(
      map((occurrence) => ({ message: t('success.occurrence.reopened'), occurrence })),
    );
  }
}
