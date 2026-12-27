import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { ApiPaginatedEnvelope, DefaultPaginationQueryDto, paginated } from '@bge/shared';
import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START, OPEN_WINDOW_HOURS } from '../occurrence/live-state';
import { CreateCheckInDto } from './dto/create-check-in.dto';
import { EventCheckInService } from './event-check-in.service';

/** What a check-in carries, on every route that answers with one (#1748). */
const CHECK_IN_DESCRIPTION =
  'A check-in carries `checkedInAt`, `checkedInById` (the user who made it, `null` when the actor wasn’t a user ' +
  'or their account is deleted) and `attendee`: the attendee’s id, RSVP, `guestName` and user, or `null` when ' +
  'the actor doesn’t have permission to read the event’s attendees. A check-in is a record of its own, and ' +
  'never changes the attendee’s RSVP.';

/**
 * Check-ins to a date of an event (#1748): an attendee's recorded arrival.
 * The routes sit under the date's own path.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('event-check-ins')
@UseGuards(PoliciesGuard)
@ApiParam({ name: 'eventId', type: String })
@ApiParam({ name: 'occurrenceId', type: String })
@Controller('events/:eventId/occurrences/:occurrenceId/check-ins')
export class EventCheckInController {
  constructor(private readonly checkInService: EventCheckInService) {}

  @ApiOperation({
    summary: 'List the check-ins to a date',
    description:
      'In the order they were made, then id. The check-in of an attendee who was since removed from the event ' +
      'stays listed. Needs the `read:event_check_in` permission, which every event role holds, spectators ' +
      'included; household members read them through its household variant. Paginated: `?page=` (1-based) and ' +
      '`?limit=`, with a `pagination` envelope carrying `total`, `totalPages` and `hasMore`. Pages are offsets ' +
      `into a live list, so a check-in undone between requests can shift the rows after it. ${CHECK_IN_DESCRIPTION}`,
  })
  @ApiPaginatedEnvelope('checkIns')
  @ApiResponse({ status: Http.BadRequest, description: 'A page or limit out of range, or an unknown query parameter' })
  @ApiResponse({ status: Http.NotFound, description: 'Event or date not found' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.EventCheckIn))
  @Get()
  listCheckIns(
    @Param('eventId') eventId: string,
    @Param('occurrenceId') occurrenceId: string,
    @Query() pagination: DefaultPaginationQueryDto,
  ) {
    return from(this.checkInService.listCheckIns(eventId, occurrenceId, pagination)).pipe(
      map((page) => paginated('checkIns', page, pagination, ResourceType.EventCheckIn)),
    );
  }

  @ApiOperation({
    summary: 'Check an attendee in to a date',
    description:
      'With no `attendeeId`, or with your own, you check yourself in, which every event role may do ' +
      '(`create:event_check_in:self`). Naming anyone else, an attendee without an account included, needs ' +
      '`create:event_check_in`, which the host, co-hosts and organizers hold. Only a confirmed date that hasn’t ' +
      'ended takes a check-in. A live date takes one at any time. The first check-in to a date nobody has ' +
      'opened makes it live, without notifying anyone, so it has to come when the date may go live: you can ' +
      'check yourself in from as many hours before the start as the server’s `selfCheckInHoursBeforeStart` ' +
      `setting says (by default ${DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START} hours), and a host can check ` +
      `anyone else in from ${OPEN_WINDOW_HOURS.beforeStart} hours before the start, both until ` +
      `${OPEN_WINDOW_HOURS.afterEnd} hours after the scheduled end; after that it is too late ` +
      '(CHECK_IN_TOO_LATE). A date with no start takes a host’s check-in of anyone else at any time, and your ' +
      'own only once it is live. You can’t check yourself in while your RSVP ' +
      `says you aren’t attending, though a host can check you in. ${CHECK_IN_DESCRIPTION}`,
  })
  @ApiResponse({ status: Http.Created, description: 'Checked in' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'The event is archived (code EVENT_ARCHIVED). The date doesn’t take the check-in yet (code CHECK_IN_NOT_OPEN_YET, with `opensAt`, which is `null` for ' +
      'your own check-in to a date with no start), or nobody opened it and it is too late for a first check-in ' +
      '(code CHECK_IN_TOO_LATE, with `closesAt`). The date has ended, which a date cancelled while it was live ' +
      'has too (code OCCURRENCE_ENDED), or it isn’t confirmed (code OCCURRENCE_NOT_CONFIRMED, with its status as ' +
      '`state`). Or the attendee was removed from the event (code CHECK_IN_ATTENDEE_REMOVED), or your RSVP says ' +
      'you aren’t attending (code CHECK_IN_NOT_ATTENDING, with your RSVP as `state`). Or `attendeeId` isn’t a ' +
      'non-empty string, or the body has a property it doesn’t take (a validation error)',
  })
  @ApiResponse({
    status: Http.Unauthorized,
    description: 'The actor’s account was deleted during the request (code ACCOUNT_DELETED)',
  })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'The actor isn’t an attendee of the event, or may not check this attendee in. This is answered before ' +
      'anything about the date’s state, and before whether the attendee named is in the event.',
  })
  @ApiResponse({
    status: Http.NotFound,
    description:
      'Event or date not found. Or the attendee isn’t in the event, which only an actor who may check anyone in ' +
      'to its dates is told',
  })
  @ApiResponse({
    status: Http.Conflict,
    description: 'The attendee is checked in already (code CHECK_IN_ALREADY_EXISTS)',
  })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.EventCheckIn))
  @Post()
  checkIn(
    @Param('eventId') eventId: string,
    @Param('occurrenceId') occurrenceId: string,
    @Body() dto: CreateCheckInDto,
  ) {
    return from(this.checkInService.checkIn(eventId, occurrenceId, dto)).pipe(
      map((checkIn) => ({ message: t('success.event_check_in.checked_in'), checkIn })),
    );
  }

  @ApiOperation({
    summary: 'Undo a check-in',
    description:
      'Deletes the check-in. Needs `delete:event_check_in`, which the host, co-hosts and organizers hold. A date ' +
      'that went live on this check-in stays live: a host ends it. A date that has ended takes no undo: a host ' +
      'reopens it first. A date cancelled while it was live can’t be reopened, so its check-ins stay as they ' +
      `were. ${CHECK_IN_DESCRIPTION}`,
  })
  @ApiParam({ name: 'checkInId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Check-in undone' })
  @ApiResponse({
    status: Http.BadRequest,
    description: 'The date has ended, which a date cancelled while it was live has too (code OCCURRENCE_ENDED)',
  })
  @ApiResponse({
    status: Http.Forbidden,
    description: 'The actor may not undo this check-in. This is answered before anything about the date’s state.',
  })
  @ApiResponse({
    status: Http.NotFound,
    description: 'Event not found, or the check-in isn’t one of this date’s (code CHECK_IN_NOT_FOUND)',
  })
  @CheckPolicies((ability) => ability.can(Action.delete, ResourceType.EventCheckIn))
  @Delete(':checkInId')
  undoCheckIn(
    @Param('eventId') eventId: string,
    @Param('occurrenceId') occurrenceId: string,
    @Param('checkInId') checkInId: string,
  ) {
    return from(this.checkInService.undoCheckIn(eventId, occurrenceId, checkInId)).pipe(
      map((checkIn) => ({ message: t('success.event_check_in.undone'), checkIn })),
    );
  }
}
