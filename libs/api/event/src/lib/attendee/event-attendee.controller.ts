import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { ApiPaginatedEnvelope, DefaultPaginationQueryDto, paginated } from '@bge/shared';
import { Body, Controller, Delete, Get, HttpCode, Logger, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import type { SchemaObject } from '@nestjs/swagger';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map, tap } from 'rxjs/operators';
import {
  EVENT_ARCHIVED_DESCRIPTION,
  EVENT_TAKES_NO_PLANNING_DESCRIPTION,
} from '../lifecycle/event-state-descriptions.constant';
import { AddAttendeeDto } from './dto/add-attendee.dto';
import { AddGameToListDto } from './dto/add-game-to-list.dto';
import { ChangeAttendeeRoleDto } from './dto/change-attendee-role.dto';
import { OFFER_GAMES_MAX_IDS, OfferGamesDto } from './dto/offer-games.dto';
import { UpdateAttendeeStatusDto } from './dto/update-attendee-status.dto';
import { EventAttendeeService } from './event-attendee.service';
import { OFFER_REFUSALS } from './offer-outcome';

/**
 * The batch offer's answer (#1188). `reason` and `outcome` are enums here, not
 * only prose, so a client generated from the document can branch on them.
 * Each outcome is its own variant, as `OfferResult` is, so what it always
 * carries is required. The entry is the offered-game shape, which has no
 * model of its own yet.
 */
const OFFER_RESULTS_SCHEMA: SchemaObject = {
  type: 'object',
  required: ['results'],
  properties: {
    results: {
      type: 'array',
      items: {
        oneOf: [
          {
            type: 'object',
            required: ['collectionId', 'outcome', 'entry'],
            properties: {
              collectionId: { type: 'string' },
              outcome: { type: 'string', enum: ['added', 'alreadyOffered'] },
              entry: { type: 'object', additionalProperties: true, description: 'The offered game' },
            },
          },
          {
            type: 'object',
            required: ['collectionId', 'outcome', 'reason', 'message'],
            properties: {
              collectionId: { type: 'string' },
              outcome: { type: 'string', enum: ['refused'] },
              reason: { type: 'string', enum: [...OFFER_REFUSALS], description: 'Why it was refused' },
              message: { type: 'string', description: "The refusal, in the caller's language" },
            },
          },
        ],
      },
    },
  },
};

@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('event-attendees')
@UseGuards(PoliciesGuard)
@Controller('events/:eventId/attendees')
export class EventAttendeeController {
  private readonly logger = new Logger(EventAttendeeController.name);

  constructor(private readonly attendeeService: EventAttendeeService) {}

  @ApiOperation({
    summary: 'List attendees for an event',
    description:
      'In the order attendees were first added, then id; an attendee added again keeps their first place. ' +
      '**Paginated since #373**, this read used to return every attendee of the event: `?page=` (1-based) and ' +
      '`?limit=`, with a `pagination` envelope carrying `total`, `totalPages` and `hasMore`. A client that assumed ' +
      'one complete list must now page. Pages are offsets into a live list, so an attendee removed or added again ' +
      'between requests can shift the rows after them, and a row can be missed or repeated.',
  })
  @ApiParam({ name: 'eventId', type: String })
  @ApiPaginatedEnvelope('attendees')
  @ApiResponse({ status: Http.BadRequest, description: 'A page or limit out of range, or an unknown query parameter' })
  @ApiResponse({ status: Http.NotFound, description: 'Event not found' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.EventAttendee))
  @Get()
  getAttendees(@Param('eventId') eventId: string, @Query() pagination: DefaultPaginationQueryDto) {
    return from(this.attendeeService.getAttendees(eventId, pagination)).pipe(
      map((page) => paginated('attendees', page, pagination, ResourceType.EventAttendee)),
    );
  }

  @ApiOperation({ summary: 'Get a single attendee' })
  @ApiParam({ name: 'eventId', type: String })
  @ApiParam({ name: 'attendeeId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Attendee retrieved' })
  @ApiResponse({ status: Http.NotFound, description: 'Attendee or event not found' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.EventAttendee))
  @Get(':attendeeId')
  getAttendee(@Param('eventId') eventId: string, @Param('attendeeId') attendeeId: string) {
    return from(this.attendeeService.getAttendee(eventId, attendeeId)).pipe(map((attendee) => ({ attendee })));
  }

  @ApiOperation({
    summary: 'Add a person without an account to an event, by name',
    description:
      'A registered user is invited instead, with `POST /events/:eventId/invites`, and becomes an attendee ' +
      'by accepting (#742). A body naming a `userId` is refused.',
  })
  @ApiParam({ name: 'eventId', type: String })
  @ApiResponse({ status: Http.Created, description: 'Attendee added' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      `${EVENT_TAKES_NO_PLANNING_DESCRIPTION}; or an invalid field, a missing name, or a \`userId\` ` +
      '(code `ATTENDEE_USER_NEEDS_INVITE`): a registered user is invited instead',
  })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'No attendee grant on this event, or a co-host, organizer or moderator role from an organizer or moderator: ' +
      "only the event's host or co-host, or an owner or admin of its household, gives those out",
  })
  @ApiResponse({ status: Http.NotFound, description: 'Event not found or deleted' })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.EventAttendee))
  @Post()
  addAttendee(@Param('eventId') eventId: string, @Body() dto: AddAttendeeDto) {
    return from(this.attendeeService.addAttendee(eventId, dto)).pipe(
      tap((attendee) => this.logger.log(`Attendee ${attendee.id} added to event ${eventId}`)),
      map((attendee) => ({ message: t('success.attendee.added'), attendee })),
    );
  }

  @ApiOperation({
    summary: 'Remove an attendee from an event',
    description:
      'Marks the attendee removed and deletes their event role. Their votes are kept and stop counting; the nominations of games they offered pause, and the games they supply leave the lineup. Adding the same user again revives the row.',
  })
  @ApiParam({ name: 'eventId', type: String })
  @ApiParam({ name: 'attendeeId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Attendee removed' })
  @ApiResponse({ status: Http.NotFound, description: 'Attendee not found, or already removed' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'No attendee grant on this event, or an organizer or moderator removing a host, co-host, organizer or moderator',
  })
  @CheckPolicies((ability) => ability.can(Action.delete, ResourceType.EventAttendee))
  @Delete(':attendeeId')
  removeAttendee(@Param('eventId') eventId: string, @Param('attendeeId') attendeeId: string) {
    return from(this.attendeeService.removeAttendee(eventId, attendeeId)).pipe(
      tap(() => this.logger.log(`Attendee ${attendeeId} removed from event ${eventId}`)),
      map((attendee) => ({
        message: t('success.attendee.removed'),
        attendee,
      })),
    );
  }

  @ApiOperation({
    summary: "Change an attendee's event role",
    description:
      'Gives the attendee another event role in place (#1171): their RSVP, notes and offered games stay as they ' +
      'are. A host, co-host, or owner or admin of its household gives any of the roles; an organizer or moderator ' +
      'moves an attendee only between participant, guest and spectator. Outstanding invites the attendee sent, ' +
      'and could no longer send, are revoked. A role that moderates the event chat ends a host mute on them. ' +
      'The attendee is notified, unless they made the change. The role they already hold changes nothing.',
  })
  @ApiParam({ name: 'eventId', type: String })
  @ApiParam({ name: 'attendeeId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Role changed, or already held' })
  @ApiResponse({
    status: Http.BadRequest,
    description: `${EVENT_ARCHIVED_DESCRIPTION}, or not a role an attendee can be given`,
  })
  @ApiResponse({
    status: Http.Forbidden,
    description: 'No attendee grant on this event that covers both the role they hold and the one asked for',
  })
  @ApiResponse({ status: Http.NotFound, description: 'Attendee or event not found, or the attendee was removed' })
  @ApiResponse({
    status: Http.Conflict,
    description: "The attendee is the event's host, whose role can't be changed (code `ATTENDEE_HOST_ROLE_FIXED`)",
  })
  // Never `update`: every attending role holds one on their own row, for their
  // RSVP, and nothing enforces its field limit (#589), so asking it here would
  // let a participant make themselves a co-host (#1171).
  @CheckPolicies(
    (ability) =>
      ability.can(Action.create, ResourceType.EventAttendee) && ability.can(Action.delete, ResourceType.EventAttendee),
  )
  @Patch(':attendeeId/role')
  changeRole(
    @Param('eventId') eventId: string,
    @Param('attendeeId') attendeeId: string,
    @Body() dto: ChangeAttendeeRoleDto,
  ) {
    return from(this.attendeeService.changeRole(eventId, attendeeId, dto)).pipe(
      tap(() => this.logger.log(`Attendee ${attendeeId} given the role ${dto.role} on event ${eventId}`)),
      map((attendee) => ({ message: t('success.attendee.role_changed'), attendee })),
    );
  }

  @ApiOperation({ summary: 'Update attendee status (RSVP)' })
  @ApiParam({ name: 'eventId', type: String })
  @ApiParam({ name: 'attendeeId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Status updated' })
  @ApiResponse({ status: Http.BadRequest, description: EVENT_TAKES_NO_PLANNING_DESCRIPTION })
  @ApiResponse({ status: Http.NotFound, description: 'Attendee not found' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.EventAttendee))
  @Patch(':attendeeId/status')
  updateStatus(
    @Param('eventId') eventId: string,
    @Param('attendeeId') attendeeId: string,
    @Body() dto: UpdateAttendeeStatusDto,
  ) {
    return from(this.attendeeService.updateStatus(eventId, attendeeId, dto)).pipe(
      map((attendee) => ({
        message: t('success.attendee.status_updated'),
        attendee,
      })),
    );
  }

  @ApiOperation({
    summary: 'List the games an attendee offers',
    description:
      "One attendee's offered games, in the shape and order of `GET /events/:eventId/offered-games`: game title, " +
      "then entry id. Games taken back, and games removed from the attendee's collection, are left out; a removed " +
      'game shows again when it is added back. **Paginated since #1001**, this read used to return ' +
      'every game: `?page=` (1-based) and `?limit=`, with a `pagination` envelope carrying `total`, `totalPages` and ' +
      "`hasMore`. To filter one attendee's games, use `?attendeeIds=` on the offered-games read.",
  })
  @ApiParam({ name: 'eventId', type: String })
  @ApiParam({ name: 'attendeeId', type: String })
  @ApiPaginatedEnvelope('games')
  @ApiResponse({ status: Http.BadRequest, description: 'A page or limit out of range, or an unknown query parameter' })
  @ApiResponse({ status: Http.NotFound, description: 'Event or attendee not found' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.EventAttendeeGameList))
  @Get(':attendeeId/games')
  getGameList(
    @Param('eventId') eventId: string,
    @Param('attendeeId') attendeeId: string,
    @Query() pagination: DefaultPaginationQueryDto,
  ) {
    return from(this.attendeeService.getGameList(eventId, attendeeId, pagination)).pipe(
      map((page) => paginated('games', page, pagination, ResourceType.EventAttendeeGameList)),
    );
  }

  @ApiOperation({ summary: "Add a game to an attendee's available list" })
  @ApiParam({ name: 'eventId', type: String })
  @ApiParam({ name: 'attendeeId', type: String })
  @ApiResponse({ status: Http.Created, description: 'Game added to list' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      `${EVENT_TAKES_NO_PLANNING_DESCRIPTION}; or the attendee was added by name, so has no collection to offer from ` +
      '(code ATTENDEE_HAS_NO_COLLECTION), ' +
      'the entry was removed from its collection, the entry is for a product, which an event can’t be offered yet ' +
      '(code PRODUCT_NOT_OFFERABLE), or a malformed body',
  })
  @ApiResponse({
    status: Http.Forbidden,
    description: "No grant to offer games for this attendee, or the entry isn't in the attendee's collection",
  })
  @ApiResponse({ status: Http.NotFound, description: 'Event, attendee or collection entry not found' })
  @ApiResponse({ status: Http.Conflict, description: 'Game already in list' })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.EventAttendeeGameList))
  @Post(':attendeeId/games')
  addGameToList(
    @Param('eventId') eventId: string,
    @Param('attendeeId') attendeeId: string,
    @Body() dto: AddGameToListDto,
  ) {
    return from(this.attendeeService.addGameToList(eventId, attendeeId, dto)).pipe(
      map((entry) => ({ message: t('success.attendee.game_added'), entry })),
    );
  }

  @ApiOperation({
    summary: 'Offer several games at once',
    description:
      "Offers several of the attendee's collection entries to the event, each a game with a choice of its " +
      `expansions: at most ${OFFER_GAMES_MAX_IDS} entries in all, counting expansions, each named once. Each ` +
      'entry is judged as the single add judges one, and an expansion must also expand its game. A bad entry ' +
      'loses nothing else, so the request answers 200 with one result per entry, in request order, each ' +
      'expansion right after its game: `added` (new, or taken back earlier and offered again with its id) or ' +
      '`alreadyOffered`, each with its `entry` in the offered-game shape, or `refused`, with a stable `reason` ' +
      `(${OFFER_REFUSALS.join(', ')}) beside a translated \`message\`. The expansions of a refused game are ` +
      '`baseRefused`; those of a game already offered go ahead. An expansion linked to its game but on another ' +
      'platform is `differentPlatform`. An entry removed from its collection is `removedFromCollection`, even one ' +
      'already offered. An entry for a product is `productNotOfferable`, named as a game or as an expansion: events ' +
      'take only games for now. For an attendee added by name, who has no collection, every entry is refused, even one ' +
      'already offered: `attendeeHasNoCollection`, or `notFound` for an id that names no entry.',
  })
  @ApiParam({ name: 'eventId', type: String })
  @ApiParam({ name: 'attendeeId', type: String })
  @ApiResponse({
    status: Http.Ok,
    description: 'What happened to each collection entry, under `results`',
    schema: OFFER_RESULTS_SCHEMA,
  })
  @ApiResponse({
    status: Http.BadRequest,
    description: `${EVENT_TAKES_NO_PLANNING_DESCRIPTION}; or no items, more entries than the cap, an entry named twice, or a malformed item`,
  })
  @ApiResponse({ status: Http.Forbidden, description: 'No grant to offer games for this attendee' })
  @ApiResponse({ status: Http.NotFound, description: 'Event or attendee not found' })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.EventAttendeeGameList))
  @HttpCode(Http.Ok)
  @Post(':attendeeId/games/batch')
  offerGames(@Param('eventId') eventId: string, @Param('attendeeId') attendeeId: string, @Body() dto: OfferGamesDto) {
    return from(this.attendeeService.offerGames(eventId, attendeeId, dto)).pipe(map((results) => ({ results })));
  }

  @ApiOperation({ summary: "Remove a game from an attendee's available list" })
  @ApiParam({ name: 'eventId', type: String })
  @ApiParam({ name: 'attendeeId', type: String })
  @ApiParam({ name: 'gameListId', type: String })
  @ApiResponse({ status: Http.Ok, description: 'Game removed from list' })
  @ApiResponse({ status: Http.NotFound, description: 'Game list entry not found' })
  @ApiResponse({
    status: Http.Conflict,
    description: 'The game supplies a nomination awaiting an outcome, or a game in the lineup',
  })
  @CheckPolicies((ability) => ability.can(Action.delete, ResourceType.EventAttendeeGameList))
  @Delete(':attendeeId/games/:gameListId')
  removeGameFromList(
    @Param('eventId') eventId: string,
    @Param('attendeeId') attendeeId: string,
    @Param('gameListId') gameListId: string,
  ) {
    return from(this.attendeeService.removeGameFromList(eventId, attendeeId, gameListId)).pipe(
      map((entry) => ({ message: t('success.attendee.game_removed'), entry })),
    );
  }
}
