import { Action, NominationStatus, ResourceType } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { ApiPaginatedEnvelope, DefaultPaginationQueryDto, paginated } from '@bge/shared';
import { Body, Controller, Get, Logger, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map, tap } from 'rxjs/operators';
import { CastVoteDto } from '../dto/cast-vote.dto';
import type { ResolvedStatus } from '../interfaces/vote.interface';
import { EVENT_TAKES_NO_PLANNING_DESCRIPTION } from '../lifecycle/event-state-descriptions.constant';
import { DirectAddGameDto } from './dto/direct-add-game.dto';
import { NominateGameDto } from './dto/nominate-game.dto';
import { EventGameNominationService } from './event-game-nomination.service';

/** What the resolve route says of each outcome, in plain words rather than the status's name (#798). */
const RESOLVED_MESSAGES = {
  [NominationStatus.Passed]: 'success.nomination.passed',
  [NominationStatus.Failed]: 'success.nomination.failed',
  [NominationStatus.QuorumNotMet]: 'success.nomination.quorum_not_met',
} as const satisfies Readonly<Record<ResolvedStatus, I18nPath>>;

/** What the reads say of the attendees and the lineup game a nomination names (#1213, #799). */
const NOMINATION_LINKS =
  '`nominatedBy` is the attendee who made the nomination, and `suppliedFrom.attendee` the attendee whose ' +
  'offered game supplies it. Each is `null` when you cannot read that attendee; `nominatedById` and ' +
  '`suppliedFrom.attendeeId` are always served. `elevatedTo` is the lineup game the nomination became, ' +
  "`{ id, occurrenceId }`, and is `null` when its game isn't in the lineup, or you cannot read the lineup or " +
  "the game's date.";

@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('event-game-nominations')
@ApiParam({ name: 'eventId', type: String })
@UseGuards(PoliciesGuard)
@Controller('events/:eventId/nominations')
export class EventGameNominationController {
  private readonly logger = new Logger(EventGameNominationController.name);

  constructor(private readonly nominationService: EventGameNominationService) {}

  @ApiOperation({
    summary: 'List nominations for an event',
    description:
      'Newest first. **Paginated since #372** — this read used to return every nomination on the event, a ' +
      'set that grows with the attendees: `?page=` (1-based) and `?limit=`, with a `pagination` envelope ' +
      'carrying `total`, `totalPages` and `hasMore`. A client that assumed one complete list must now page. ' +
      'See #230; the row shape is modelled in #402.\n\n' +
      NOMINATION_LINKS,
  })
  @ApiPaginatedEnvelope('nominations')
  @ApiResponse({ status: Http.NotFound, description: 'Event not found' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.EventGameNomination))
  @Get()
  getNominations(@Param('eventId') eventId: string, @Query() pagination: DefaultPaginationQueryDto) {
    return from(this.nominationService.getNominations(eventId, pagination)).pipe(
      map((page) => paginated('nominations', page, pagination, ResourceType.EventGameNomination)),
    );
  }

  @ApiOperation({ summary: 'Get a single nomination', description: NOMINATION_LINKS })
  @ApiParam({ name: 'nominationId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Nomination retrieved' })
  @ApiResponse({ status: Http.NotFound, description: 'Nomination not found' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.EventGameNomination))
  @Get(':nominationId')
  getNomination(@Param('eventId') eventId: string, @Param('nominationId') nominationId: string) {
    return from(this.nominationService.getNomination(eventId, nominationId)).pipe(
      map((nomination) => ({ nomination })),
    );
  }

  @ApiOperation({ summary: 'Nominate a game for the event' })
  @ApiParam({ name: 'eventId', type: String })
  @ApiResponse({ status: Http.Created, description: 'Nomination created' })
  @ApiResponse({ status: Http.BadRequest, description: EVENT_TAKES_NO_PLANNING_DESCRIPTION })
  @ApiResponse({ status: Http.Forbidden, description: 'Mode does not allow nominations' })
  @ApiResponse({ status: Http.Conflict, description: 'The attendee offering the game is not attending' })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.EventGameNomination))
  @Post()
  nominate(@Param('eventId') eventId: string, @Body() dto: NominateGameDto) {
    return from(this.nominationService.nominate(eventId, dto)).pipe(
      tap((nomination) =>
        this.logger.log(`Nomination ${nomination.id} created for event ${eventId} by ${nomination.nominatedById}`),
      ),
      map((nomination) => ({
        message: t('success.nomination.created'),
        nomination,
      })),
    );
  }

  @ApiOperation({ summary: 'Withdraw your nomination' })
  @ApiParam({ name: 'eventId', type: String })
  @ApiParam({ name: 'nominationId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Nomination withdrawn' })
  @ApiResponse({
    status: Http.BadRequest,
    description: 'The nomination has already been decided or withdrawn (code NOMINATION_NOT_WITHDRAWABLE)',
  })
  @ApiResponse({ status: Http.NotFound, description: 'Nomination not found' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.EventGameNomination))
  @Patch(':nominationId/withdraw')
  withdraw(@Param('eventId') eventId: string, @Param('nominationId') nominationId: string) {
    return from(this.nominationService.withdraw(eventId, nominationId)).pipe(
      tap((nomination) =>
        this.logger.log(`Nomination ${nominationId} withdrawn for event ${eventId} by ${nomination.nominatedById}`),
      ),
      map((nomination) => ({
        message: t('success.nomination.withdrawn'),
        nomination,
      })),
    );
  }

  @ApiOperation({ summary: 'Cast or update your vote on a nomination' })
  @ApiParam({ name: 'nominationId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Vote recorded' })
  @ApiResponse({
    status: Http.BadRequest,
    description: `${EVENT_TAKES_NO_PLANNING_DESCRIPTION}; or the nomination is not open for votes (code NOMINATION_NOT_OPEN)`,
  })
  @ApiResponse({ status: Http.NotFound, description: 'Nomination not found' })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.EventGameVote))
  @Post(':nominationId/votes')
  castVote(@Param('eventId') eventId: string, @Param('nominationId') nominationId: string, @Body() dto: CastVoteDto) {
    return from(this.nominationService.castVote(eventId, nominationId, dto)).pipe(
      tap(() => this.logger.log(`Vote cast on nomination ${nominationId} for event ${eventId}: ${dto.voteType}`)),
      map((vote) => ({ message: t('success.nomination.vote_recorded'), vote })),
    );
  }

  @ApiOperation({ summary: 'Resolve a nomination (tally votes and determine outcome)' })
  @ApiParam({ name: 'eventId', type: String })
  @ApiParam({ name: 'nominationId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Nomination resolved' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      `${EVENT_TAKES_NO_PLANNING_DESCRIPTION}; the nomination is not open for votes (code NOMINATION_NOT_RESOLVABLE); ` +
      'or its supplier is offering a different game',
  })
  @ApiResponse({ status: Http.NotFound, description: 'Nomination not found' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.EventGameNomination))
  @Post(':nominationId/resolve')
  resolve(@Param('eventId') eventId: string, @Param('nominationId') nominationId: string) {
    return from(this.nominationService.resolveNomination(eventId, nominationId)).pipe(
      tap(({ resolution }) => this.logger.log(`Nomination ${nominationId} resolved: ${resolution.status}`)),
      map(({ nomination, resolution }) => ({
        message: t(RESOLVED_MESSAGES[resolution.status]),
        nomination,
        resolution,
      })),
    );
  }

  @ApiOperation({ summary: 'Host approves a nomination (HostApproval mode)' })
  @ApiParam({ name: 'nominationId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Nomination approved' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      `${EVENT_TAKES_NO_PLANNING_DESCRIPTION}; the nomination is not waiting for the host's approval ` +
      '(code NOMINATION_NOT_AWAITING_APPROVAL); or its supplier is offering a different game',
  })
  @ApiResponse({ status: Http.NotFound, description: 'Nomination not found' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.EventGameNomination))
  @Post(':nominationId/approve')
  hostApprove(@Param('eventId') eventId: string, @Param('nominationId') nominationId: string) {
    return from(this.nominationService.hostApprove(eventId, nominationId)).pipe(
      map((nomination) => ({
        message: t('success.nomination.approved'),
        nomination,
      })),
    );
  }

  @ApiOperation({ summary: 'Host rejects a nomination (HostApproval mode)' })
  @ApiParam({ name: 'nominationId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Nomination rejected' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      `${EVENT_TAKES_NO_PLANNING_DESCRIPTION}; the nomination is not waiting for the host's approval ` +
      '(code NOMINATION_NOT_AWAITING_APPROVAL); or its supplier is offering a different game',
  })
  @ApiResponse({ status: Http.NotFound, description: 'Nomination not found' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.EventGameNomination))
  @Post(':nominationId/reject')
  hostReject(@Param('eventId') eventId: string, @Param('nominationId') nominationId: string) {
    return from(this.nominationService.hostReject(eventId, nominationId)).pipe(
      map((nomination) => ({
        message: t('success.nomination.rejected'),
        nomination,
      })),
    );
  }

  @ApiOperation({ summary: 'Directly add a game to the event lineup (Direct/HostOnly mode)' })
  @ApiResponse({ status: Http.Created, description: 'Game added to event' })
  @ApiResponse({ status: Http.BadRequest, description: EVENT_TAKES_NO_PLANNING_DESCRIPTION })
  @ApiResponse({
    status: Http.Forbidden,
    description: "The event's games are chosen by nomination, not added directly (code GAME_ADDITION_NOT_DIRECT)",
  })
  @ApiResponse({ status: Http.Conflict, description: 'The attendee offering the game is not attending' })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.EventGame))
  @Post('direct-add')
  directAdd(@Param('eventId') eventId: string, @Body() dto: DirectAddGameDto) {
    return from(this.nominationService.directAddGame(eventId, dto)).pipe(
      tap((eventGame) =>
        this.logger.log(
          `Game ${eventGame.platformGameId} directly added to event ${eventId} by ${eventGame.addedById}`,
        ),
      ),
      map((eventGame) => ({
        message: t('success.nomination.game_added'),
        eventGame,
      })),
    );
  }
}
