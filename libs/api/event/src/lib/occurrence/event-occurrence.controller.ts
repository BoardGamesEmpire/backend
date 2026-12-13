import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { ApiPaginatedEnvelope, DefaultPaginationQueryDto, paginated } from '@bge/shared';
import { Body, Controller, Delete, Get, Logger, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map, tap } from 'rxjs/operators';
import { OCCURRENCE_EDIT_FIELDS } from './constants/occurrence-edit-fields.constant';
import { AddOccurrenceDto } from './dto/add-occurrence.dto';
import { CancelOccurrenceDto } from './dto/cancel-occurrence.dto';
import { SubmitAvailabilityDto } from './dto/submit-availability.dto';
import { UpdateEventOccurrenceDto } from './dto/update-event-occurrence.dto';
import { EventOccurrenceService } from './event-occurrence.service';

/**
 * What an occurrence's `policy` holds, on every route that answers with one
 * (#796, #1211). A date's policy has no read permission of its own, so it is
 * served under the event policy's. The live routes answer with a date too
 * (#1747).
 */
export const OCCURRENCE_POLICY_DESCRIPTION =
  '`policy` is the date’s own policy, only what the date overrides of the event’s: a field that is `null`, ' +
  'or a list that is empty, is the event’s, and `platformTypesUnrestricted`, `platformsUnrestricted` and ' +
  '`capacityUnrestricted` set to `true` mean no restriction of that kind on that date. `policy` is `null` when ' +
  'the actor doesn’t have permission to read the event’s policy, or when the date has no policy of its own ' +
  'and takes everything from the event’s (#796, #1211).';

/**
 * What a date's `liveState` and `endsAt` say, on every route that serves a
 * date, the event routes included (#1747). The server works both out on each
 * read and stores neither.
 */
export const OCCURRENCE_LIVE_DESCRIPTION =
  'Each date carries `liveState` and `endsAt`, which the server works out on every read and never stores ' +
  '(#1747). `liveState` is `NotOpen` until a host opens the date, `Live` while it runs, and `Ended` once a ' +
  'host ends it, it is cancelled, or it ends on its own. `endsAt` is when the date ends or ended, and `null` ' +
  'while it is `NotOpen`. A date ends on its own at the later of its scheduled end and a number of hours ' +
  'after it went live, or that many hours after a host reopens it. The hours are the server’s ' +
  '`liveDateAutoEndHours` setting, and a change to it applies from the next read, to dates that are live ' +
  'right now too.';

/**
 * What a live date does to its event, for the routes that serve an event
 * (#1747). The occurrence routes serve no event status, so they leave it out.
 */
export const EVENT_LIVE_STATUS_DESCRIPTION =
  'While one of its dates is live, an event’s `status` is `Ongoing`, before its scheduled start too.';

@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('event-occurrences')
@UseGuards(PoliciesGuard)
@ApiParam({ name: 'eventId', type: String })
@Controller('events/:eventId/occurrences')
export class EventOccurrenceController {
  private readonly logger = new Logger(EventOccurrenceController.name);

  constructor(private readonly occurrenceService: EventOccurrenceService) {}

  @ApiOperation({
    summary: 'List occurrences for an event',
    description:
      'In `sortOrder`, then id. **Paginated since #372** — this read used to return every occurrence of ' +
      'the event: `?page=` (1-based) and `?limit=`, with a `pagination` envelope carrying `total`, ' +
      '`totalPages` and `hasMore`. A client that assumed one complete list must now page. See #230; the ' +
      `row shape is modelled in #402. ${OCCURRENCE_POLICY_DESCRIPTION} ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiPaginatedEnvelope('occurrences')
  @ApiResponse({ status: Http.NotFound, description: 'Event not found' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.EventOccurrence))
  @Get()
  getOccurrences(@Param('eventId') eventId: string, @Query() pagination: DefaultPaginationQueryDto) {
    return from(this.occurrenceService.getOccurrences(eventId, pagination)).pipe(
      map((page) => paginated('occurrences', page, pagination, ResourceType.EventOccurrence)),
    );
  }

  @ApiOperation({
    summary: 'Get a single occurrence',
    description: `${OCCURRENCE_POLICY_DESCRIPTION} ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiParam({ name: 'occurrenceId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Occurrence retrieved' })
  @ApiResponse({ status: Http.NotFound, description: 'Occurrence not found' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.EventOccurrence))
  @Get(':occurrenceId')
  getOccurrence(@Param('eventId') eventId: string, @Param('occurrenceId') occurrenceId: string) {
    return from(this.occurrenceService.getOccurrence(eventId, occurrenceId)).pipe(
      map((occurrence) => ({ occurrence })),
    );
  }

  @ApiOperation({
    summary: 'Add an occurrence to the event',
    description:
      'A new date has no policy of its own until its policy is first changed, so its `policy` is `null`: it ' +
      `takes everything from the event’s (#796, #1211). ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiResponse({ status: Http.Created, description: 'Occurrence added' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'The event is cancelled, or it takes one date and already has one that is proposed or confirmed ' +
      '(code OCCURRENCE_FIXED_MODE_HAS_DATE)',
  })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.EventOccurrence))
  @Post()
  addOccurrence(@Param('eventId') eventId: string, @Body() dto: AddOccurrenceDto) {
    return from(this.occurrenceService.addOccurrence(eventId, dto)).pipe(
      tap((occ) => this.logger.log(`Occurrence ${occ.id} added to event ${eventId}`)),
      map((occurrence) => ({ message: t('success.occurrence.added'), occurrence })),
    );
  }

  @ApiOperation({
    summary: 'Update an occurrence',
    description:
      'Each field the request sends needs a permission that covers it: label, startDate, endDate, location and ' +
      "sortOrder are covered by `update:event_occurrence`, or its `:household` variant on a household's event " +
      `(#979). ${OCCURRENCE_POLICY_DESCRIPTION} ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiParam({ name: 'occurrenceId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Occurrence updated' })
  // A permission bound only to status columns can edit none of these, so it
  // is refused here rather than by the write's ceiling (#979).
  @CheckPolicies((ability) =>
    OCCURRENCE_EDIT_FIELDS.some((field) => ability.can(Action.update, ResourceType.EventOccurrence, field)),
  )
  @Patch(':occurrenceId')
  updateOccurrence(
    @Param('eventId') eventId: string,
    @Param('occurrenceId') occurrenceId: string,
    @Body() dto: UpdateEventOccurrenceDto,
  ) {
    return from(this.occurrenceService.updateOccurrence(eventId, occurrenceId, dto)).pipe(
      map((occurrence) => ({ message: t('success.occurrence.updated'), occurrence })),
    );
  }

  @ApiOperation({
    summary: 'Remove an occurrence from the event',
    description: `${OCCURRENCE_POLICY_DESCRIPTION} ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiParam({ name: 'occurrenceId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Occurrence removed' })
  @CheckPolicies((ability) => ability.can(Action.delete, ResourceType.EventOccurrence))
  @Delete(':occurrenceId')
  removeOccurrence(@Param('eventId') eventId: string, @Param('occurrenceId') occurrenceId: string) {
    return from(this.occurrenceService.removeOccurrence(eventId, occurrenceId)).pipe(
      tap(() => this.logger.log(`Occurrence ${occurrenceId} removed from event ${eventId}`)),
      map((occurrence) => ({ message: t('success.occurrence.removed'), occurrence })),
    );
  }

  @ApiOperation({
    summary: 'Confirm a proposed occurrence (Poll mode → Confirmed)',
    description:
      `Needs the \`update:event_occurrence:confirm\` permission, or its \`:household\` variant on a household's event ` +
      `(#979). ${OCCURRENCE_POLICY_DESCRIPTION} ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiParam({ name: 'occurrenceId', type: String })
  @ApiResponse({ status: Http.Created, description: 'Occurrence confirmed' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'The date is not proposed (code OCCURRENCE_TRANSITION_NOT_ALLOWED), its event is cancelled, or the date has passed (code OCCURRENCE_DATE_PASSED)',
  })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.EventOccurrence, 'confirmedAt'))
  @Post(':occurrenceId/confirm')
  confirm(@Param('eventId') eventId: string, @Param('occurrenceId') occurrenceId: string) {
    return from(this.occurrenceService.confirmOccurrence(eventId, occurrenceId)).pipe(
      map((occurrence) => ({ message: t('success.occurrence.confirmed'), occurrence })),
    );
  }

  @ApiOperation({
    summary: 'Decline a proposed occurrence (Poll mode → Declined)',
    description:
      `Needs the \`update:event_occurrence:decline\` permission, or its \`:household\` variant on a household's event ` +
      `(#979). ${OCCURRENCE_POLICY_DESCRIPTION} ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiParam({ name: 'occurrenceId', type: String })
  @ApiResponse({ status: Http.Created, description: 'Occurrence declined' })
  @ApiResponse({
    status: Http.BadRequest,
    description: 'The date is not proposed (code OCCURRENCE_TRANSITION_NOT_ALLOWED)',
  })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.EventOccurrence, 'declinedAt'))
  @Post(':occurrenceId/decline')
  decline(@Param('eventId') eventId: string, @Param('occurrenceId') occurrenceId: string) {
    return from(this.occurrenceService.declineOccurrence(eventId, occurrenceId)).pipe(
      map((occurrence) => ({ message: t('success.occurrence.declined'), occurrence })),
    );
  }

  @ApiOperation({
    summary: 'Cancel a confirmed occurrence',
    description:
      `Needs the \`update:event_occurrence:cancel\` permission, or its \`:household\` variant on a household's event ` +
      `(#979). ${OCCURRENCE_POLICY_DESCRIPTION} ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiParam({ name: 'occurrenceId', type: String })
  @ApiResponse({ status: Http.Created, description: 'Occurrence cancelled' })
  @ApiResponse({
    status: Http.BadRequest,
    description: 'The date is not confirmed (code OCCURRENCE_TRANSITION_NOT_ALLOWED)',
  })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.EventOccurrence, 'cancelledAt'))
  @Post(':occurrenceId/cancel')
  cancel(
    @Param('eventId') eventId: string,
    @Param('occurrenceId') occurrenceId: string,
    @Body() dto: CancelOccurrenceDto,
  ) {
    return from(this.occurrenceService.cancelOccurrence(eventId, occurrenceId, dto.reason)).pipe(
      map((occurrence) => ({ message: t('success.occurrence.cancelled'), occurrence })),
    );
  }

  @ApiOperation({ summary: 'Submit or update your availability for a proposed occurrence' })
  @ApiParam({ name: 'occurrenceId', type: String })
  @ApiResponse({ status: Http.Created, description: 'Availability recorded' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'The date is not proposed (code OCCURRENCE_NOT_PROPOSED), or it has passed (code OCCURRENCE_DATE_PASSED)',
  })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.EventAvailabilityVote))
  @Post(':occurrenceId/availability')
  submitAvailability(
    @Param('eventId') eventId: string,
    @Param('occurrenceId') occurrenceId: string,
    @Body() dto: SubmitAvailabilityDto,
  ) {
    return from(this.occurrenceService.submitAvailability(eventId, occurrenceId, dto)).pipe(
      tap((vote) =>
        this.logger.log(
          `User ${vote.attendeeId} submitted availability for occurrence ${occurrenceId} in event ${eventId}: ${dto.response}`,
        ),
      ),
      map((vote) => ({ message: t('success.occurrence.availability_recorded'), vote })),
    );
  }

  @ApiOperation({
    summary: 'Get aggregated availability summary for all occurrences',
    description: `Each entry names its date and carries the date’s live state. ${OCCURRENCE_LIVE_DESCRIPTION}`,
  })
  @ApiResponse({ status: Http.Ok, description: 'Availability summary retrieved' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.EventAvailabilityVote))
  @Get('summary/availability')
  getAvailabilitySummary(@Param('eventId') eventId: string) {
    return from(this.occurrenceService.getAvailabilitySummary(eventId)).pipe(map((summary) => ({ summary })));
  }
}
