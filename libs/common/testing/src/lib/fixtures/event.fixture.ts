import type {
  Event,
  EventAttendee,
  EventAttendeeGameList,
  EventAttendeeRole,
  EventOccurrence,
  EventOccurrencePolicy,
  EventPolicy,
} from '@bge/database';
import {
  EventChatAccess,
  EventParticipationStatus,
  EventSchedulingMode,
  EventType,
  GameAdditionMode,
  InterestedWeight,
  OccurrenceOverrideScope,
  OccurrenceStatus,
  PlayEditing,
  Reach,
  VoteEligibility,
  VoteQuorumType,
  VoteThresholdType,
} from '@bge/database';
import { sequence } from './sequence.js';

export function makeEventOccurrence(
  overrides: Partial<EventOccurrence> & Required<Pick<EventOccurrence, 'eventId'>>,
): EventOccurrence {
  const n = sequence();
  return {
    id: `occ-${n}`,
    label: null,
    startDate: new Date('2024-06-15T19:00:00Z'),
    endDate: new Date('2024-06-15T23:00:00Z'),
    location: null,
    status: OccurrenceStatus.Confirmed,
    sortOrder: 0,
    confirmedAt: null,
    declinedAt: null,
    cancelledById: null,
    cancelReason: null,
    cancelledAt: null,
    openedAt: null,
    openedById: null,
    endedAt: null,
    endedById: null,
    reopenedAt: null,
    reopenedById: null,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
    ...overrides,
  };
}

export function makeEventPolicy(eventId: string, overrides: Partial<EventPolicy> = {}): EventPolicy {
  const n = sequence();
  return {
    id: `policy-${n}`,
    eventId,
    allowMemberInvites: true,
    allowGuestInvites: true,
    maxAttendees: null,
    restrictToGameCategories: false,
    requireHostApprovalToJoin: false,
    allowSpectators: true,
    maxTotalParticipants: null,
    strictCapacity: false,
    gameAdditionMode: GameAdditionMode.Direct,
    restrictToAttendeePool: true,
    fillerMaxPlayTime: null,
    voteThresholdType: VoteThresholdType.SimpleMajority,
    voteThresholdValue: null,
    voteQuorumType: VoteQuorumType.None,
    voteQuorumValue: null,
    voteEligibility: VoteEligibility.ConfirmedOnly,
    interestedWeight: InterestedWeight.AsAbstain,
    votingWindowHours: null,
    occurrenceOverrideScope: OccurrenceOverrideScope.Any,
    chatEnabled: true,
    chatReadAccess: EventChatAccess.AllAttendees,
    chatPostAccess: EventChatAccess.AllAttendees,
    chatSpectatorsMayPost: false,
    playEditing: PlayEditing.Players,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
    ...overrides,
  };
}

/** A date's policy row that overrides nothing: every field the event's, and no "no restriction" flag set. */
export function makeEventOccurrencePolicy(
  occurrenceId: string,
  overrides: Partial<EventOccurrencePolicy> = {},
): EventOccurrencePolicy {
  const n = sequence();
  return {
    id: `occ-policy-${n}`,
    occurrenceId,
    restrictToGameCategories: null,
    platformTypesUnrestricted: false,
    platformsUnrestricted: false,
    maxAttendees: null,
    maxTotalParticipants: null,
    strictCapacity: null,
    capacityUnrestricted: false,
    requireHostApprovalToJoin: null,
    allowSpectators: null,
    gameAdditionMode: null,
    restrictToAttendeePool: null,
    fillerMaxPlayTime: null,
    voteThresholdType: null,
    voteThresholdValue: null,
    voteQuorumType: null,
    voteQuorumValue: null,
    voteEligibility: null,
    interestedWeight: null,
    votingWindowHours: null,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
    ...overrides,
  };
}

export function makeEventAttendee(
  overrides: Partial<EventAttendee> & Required<Pick<EventAttendee, 'eventId'>>,
): EventAttendee {
  const n = sequence();
  return {
    id: `attendee-${n}`,
    userId: `user-${n}`,
    guestName: null,
    guestEmail: null,
    status: EventParticipationStatus.Invited,
    invitedById: null,
    notes: null,
    rsvpDate: null,
    removedAt: null,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
    ...overrides,
  };
}

export function makeEventAttendeeRole(
  eventAttendeeId: string,
  roleId: string,
  overrides: Partial<EventAttendeeRole> = {},
): EventAttendeeRole {
  const n = sequence();
  return {
    id: `ear-${n}`,
    eventAttendeeId,
    roleId,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
    ...overrides,
  };
}

/**
 * An attendee's event role as the vote counts read it (#759): the role's grant
 * of the vote's permission, or none when `holdsVote` is false.
 */
export function makeVoterRole(holdsVote = true): { role: { permissions: { id: string }[] } } {
  return { role: { permissions: holdsVote ? [{ id: 'rp-1' }] : [] } };
}

export function makeEventAttendeeGameList(
  attendeeId: string,
  collectionId: string,
  overrides: Partial<EventAttendeeGameList> = {},
): EventAttendeeGameList {
  const n = sequence();
  return {
    id: `eagl-${n}`,
    attendeeId,
    collectionId,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    removedAt: null,
    ...overrides,
  };
}

export function makeEvent(overrides: Partial<Event> = {}): Event {
  const n = sequence();
  return {
    id: `event-${n}`,
    title: `Event ${n}`,
    createdById: 'user-1',
    cancelledAt: null,
    cancelReason: null,
    archivedAt: null,
    image: null,
    householdId: null,
    description: null,
    recurrenceRuleId: null,
    recurrenceStatus: null,
    schedulingMode: EventSchedulingMode.Fixed,
    location: null,
    url: null,
    type: EventType.CasualGathering,
    reach: Reach.Friends,
    clientRequestId: null,
    deletedAt: null,
    cancelledById: null,
    deletedById: null,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
    ...overrides,
  };
}
