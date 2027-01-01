import type { EventOccurrencePolicy, EventPolicy } from '@bge/database';
import {
  Action,
  EventChatAccess,
  GameAdditionMode,
  OccurrenceOverrideScope,
  PlatformType,
  Prisma,
  ResourceType,
  VoteThresholdType,
} from '@bge/database';
import { t } from '@bge/i18n';
import { AbilityService } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  createMockAbilityService,
  createMockDatabaseService,
  createTestingModuleWithDb,
  makeEvent,
  makeEventOccurrencePolicy,
  makeEventPolicy,
  rawQueryText,
} from '@bge/testing';
import { WebhookEventType } from '@bge/webhooks';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { UpdateEventPolicyDto } from './dto/update-event-policy.dto';
import type { UpdateOccurrencePolicyDto } from './dto/update-occurrence-policy.dto';
import { EventPolicyService } from './event-policy.service';
import { EventPolicyUpdatedEvent, OccurrencePolicyUpdatedEvent } from './events/event-policy.events';
import type { OccurrencePolicyView } from './policy-view';
import { POLICY_VIEW_INCLUDE } from './policy-view';

/** A ceiling of its own for each type and action, so a test can tell which one a query was given. */
const ceiling = (resourceType: string, action: string) => [{ ceiling: `${action}:${resourceType}` }];

/** The same, with a clause of its own for each field asked about beside the one every field shares. */
const ceilingByField = (resourceType: string, action: string, field?: string) => [
  ...ceiling(resourceType, action),
  { field },
];

/** Whether a policy read carries the update ceiling: the read under the lock, as opposed to the read back. */
const underUpdateCeiling = (args: { where: { AND?: unknown } }) =>
  JSON.stringify(args.where.AND ?? null).includes(JSON.stringify(ceiling(ResourceType.EventPolicy, Action.update)[0]));

/** The lists stored on the policy, as the ids and types they hold. */
interface StoredLists {
  categoryIds: string[];
  platformIds: string[];
  types: PlatformType[];
}

/** A policy row as a read with the view's embed returns it: the lists as join rows. */
const withJoinRows = (policy: EventPolicy, lists: StoredLists) => ({
  ...policy,
  allowedPlatformTypes: lists.types.map((platformType) => ({ platformType })),
  allowedPlatforms: lists.platformIds.map((platformId) => ({ platformId })),
  allowedCategories: lists.categoryIds.map((categoryId) => ({ categoryId })),
});

/** The policy as it is served, with the lists as plain lists. */
const asView = (policy: EventPolicy, lists: StoredLists = { types: [], platformIds: [], categoryIds: [] }) => ({
  ...policy,
  allowedPlatformTypes: lists.types,
  allowedPlatformIds: lists.platformIds,
  allowedCategoryIds: lists.categoryIds,
});

/** A date's own policy, which overrides only what it is given. */
const datePolicy = (occurrenceId: string, overrides: Partial<OccurrencePolicyView> = {}): OccurrencePolicyView => ({
  ...makeEventOccurrencePolicy(occurrenceId),
  allowedPlatformTypes: [],
  allowedPlatformIds: [],
  allowedCategoryIds: [],
  ...overrides,
});

/** A date's policy row as a read with the view's embed returns it: the lists as join rows. */
const withDateJoinRows = ({
  allowedPlatformTypes,
  allowedPlatformIds,
  allowedCategoryIds,
  ...row
}: OccurrencePolicyView) => ({
  ...row,
  allowedPlatformTypes: allowedPlatformTypes.map((platformType) => ({ platformType })),
  allowedPlatforms: allowedPlatformIds.map((platformId) => ({ platformId })),
  allowedCategories: allowedCategoryIds.map((categoryId) => ({ categoryId })),
});

const dependentRecordNotFound = () =>
  new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
    code: 'P2025',
    clientVersion: 'test',
  });

describe('EventPolicyService', () => {
  let service: EventPolicyService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let emitter: { emit: jest.Mock };

  /** The transaction's client, apart from `db`, so a write outside the transaction can't pass for one inside it. */
  let tx: MockDatabaseService;

  /** The policy row the read under the lock finds. */
  let stored: EventPolicy | null;

  /** The policy row the read under the read ceiling finds after the write. */
  let readable: EventPolicy | null;

  /** The lists stored on the policy. */
  let lists: StoredLists;

  /** Each date's own policy, as it is served. */
  let datePolicies: OccurrencePolicyView[];

  // The service's log lines by level: a refusal the route is specified to
  // give logs nothing at error level, and a failure still does (#238).
  let errorLog: jest.SpyInstance;
  let debugLog: jest.SpyInstance;

  const update = (dto: UpdateEventPolicyDto) => service.updatePolicy('event-1', dto);

  beforeEach(async () => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    debugLog = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockImplementation(ceiling);
    emitter = { emit: jest.fn() };

    const ctx = await createTestingModuleWithDb({
      providers: [
        EventPolicyService,
        { provide: EventEmitter2, useValue: emitter },
        { provide: AbilityService, useValue: abilityService },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(EventPolicyService);

    tx = createMockDatabaseService();
    db.$transaction.mockImplementation((async (callback: (client: MockDatabaseService) => Promise<unknown>) => {
      const result = await callback(tx);

      // Nothing is told of a change before it commits.
      expect(emitter.emit).not.toHaveBeenCalled();

      return result;
    }) as never);

    stored = makeEventPolicy('event-1', { id: 'policy-1' });
    readable = null;
    datePolicies = [];
    lists = { types: [], platformIds: [], categoryIds: [] };

    tx.$queryRaw.mockResolvedValue([]);
    tx.event.findUnique.mockResolvedValue(makeEvent({ id: 'event-1' }));

    // The read under the lock carries the update ceiling; the read back carries the read ceiling.
    tx.eventPolicy.findUnique.mockImplementation(((args: { where: { AND?: unknown } }) =>
      Promise.resolve(
        underUpdateCeiling(args) ? stored && withJoinRows(stored, lists) : readable && withJoinRows(readable, lists),
      )) as never);
    tx.eventOccurrencePolicy.findMany.mockImplementation((() =>
      Promise.resolve(datePolicies.map(withDateJoinRows))) as never);
    tx.eventPolicy.update.mockImplementation(((args: { data: Partial<EventPolicy> }) =>
      Promise.resolve({ ...(stored as EventPolicy), ...args.data })) as never);
  });

  afterEach(() => jest.restoreAllMocks());

  // The lock is the one a date write and an event write take, so the policy
  // and the dates' overrides it is checked against can't change before the
  // write lands, and a deleted event answers 404. The policy is read next,
  // under the grant's ceiling, before anything that could refuse with a 400
  // is read. The lists are rewritten before the read back, so the answer
  // serves them as written (#796, #1268).
  it('locks the event, reads the policy under the update ceiling before the date policies, and writes before reading back (#796)', async () => {
    const order: string[] = [];
    const record =
      <T>(label: string, answer: () => T) =>
      () => {
        order.push(label);
        return Promise.resolve(answer());
      };

    tx.$queryRaw.mockImplementation(record('lock', () => []) as never);
    tx.eventPolicy.findUnique.mockImplementation(((args: { where: { AND?: unknown } }) =>
      underUpdateCeiling(args)
        ? record('read policy', () => stored && withJoinRows(stored, lists))()
        : record('read back', () => readable && withJoinRows(readable, lists))()) as never);
    tx.eventOccurrencePolicy.findMany.mockImplementation(
      record('read date policies', () => datePolicies.map(withDateJoinRows)) as never,
    );
    tx.platform.count.mockImplementation(record('check references', () => 1) as never);
    tx.eventPolicy.update.mockImplementation(record('update', () => stored) as never);
    tx.eventPolicyPlatform.deleteMany.mockImplementation(record('delete list', () => ({ count: 0 })) as never);
    tx.eventPolicyPlatform.createMany.mockImplementation(record('create list', () => ({ count: 1 })) as never);

    await update({ gameAdditionMode: GameAdditionMode.RequiresVote, allowedPlatformIds: ['plat-1'] });

    expect(rawQueryText(tx.$queryRaw.mock.calls[0][0])).toMatch(
      /^SELECT id FROM events WHERE id = \? FOR NO KEY UPDATE$/,
    );
    expect(order).toEqual([
      'lock',
      'read policy',
      'read date policies',
      'check references',
      'update',
      'delete list',
      'create list',
      'read back',
    ]);
    expect(tx.eventPolicy.findUnique).toHaveBeenNthCalledWith(1, {
      where: { eventId: 'event-1', AND: ceiling(ResourceType.EventPolicy, Action.update) },
      include: POLICY_VIEW_INCLUDE,
    });
    expect(tx.eventOccurrencePolicy.findMany).toHaveBeenCalledWith({
      where: { occurrence: { eventId: 'event-1' } },
      include: POLICY_VIEW_INCLUDE,
    });
  });

  describe('on a cancelled or archived event (#956)', () => {
    const AT = new Date('2026-06-01T12:00:00.000Z');

    it('refuses an archived event, and writes nothing (#956)', async () => {
      tx.event.findUnique.mockResolvedValue(makeEvent({ id: 'event-1', archivedAt: AT }));

      await expect(update({ maxAttendees: 5 })).rejects.toMatchObject({ status: 400, code: 'EVENT_ARCHIVED' });

      expect(tx.eventPolicy.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    // Its host may be putting it right before reopening it.
    it('still changes the policy of a cancelled event (#956)', async () => {
      tx.event.findUnique.mockResolvedValue(makeEvent({ id: 'event-1', cancelledAt: AT }));

      await update({ maxAttendees: 5 });

      expect(tx.eventPolicy.update).toHaveBeenCalled();
    });

    it("answers 403, not the event's state, to a caller without the grant (#956)", async () => {
      tx.event.findUnique.mockResolvedValue(makeEvent({ id: 'event-1', archivedAt: AT }));
      stored = null;

      await expect(update({ maxAttendees: 5 })).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // The patch is judged merged over what is stored: a value already stored
  // satisfies a type that needs one, and a value neither holds doesn't (#796).
  describe('the voting policy the patch leaves', () => {
    it('refuses a threshold type that needs a value the patch and the stored policy both lack (#796)', async () => {
      await expect(update({ voteThresholdType: VoteThresholdType.Supermajority })).rejects.toMatchObject({
        status: 400,
        response: { code: 'EVENT_POLICY_INVALID', message: t('errors.event_policy.threshold_value_required') },
      });

      expect(tx.eventPolicy.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('accepts a threshold type whose value is already stored (#796)', async () => {
      stored = makeEventPolicy('event-1', { id: 'policy-1', voteThresholdValue: 66 });

      await update({ voteThresholdType: VoteThresholdType.Supermajority });

      expect(tx.eventPolicy.update).toHaveBeenCalled();
    });

    // The date sets Supermajority and relies on the event's value, so
    // clearing the event's value leaves the date's policy with none.
    it("refuses a patch that leaves a date's effective vote threshold without a value (#796)", async () => {
      stored = makeEventPolicy('event-1', { id: 'policy-1', voteThresholdValue: 66 });
      datePolicies = [datePolicy('occ-1', { voteThresholdType: VoteThresholdType.Supermajority })];

      await expect(update({ voteThresholdValue: null })).rejects.toMatchObject({
        status: 400,
        response: {
          code: 'EVENT_POLICY_INVALID',
          message: t('errors.event_policy.threshold_value_required'),
          occurrenceIds: ['occ-1'],
        },
      });

      expect(tx.eventPolicy.update).not.toHaveBeenCalled();
    });

    // The host changed the event, and the date reads its count of 3 as a
    // Supermajority percentage, so the refusal names the date (#1274).
    it("names the date whose percentage threshold would read the event's FixedCount as below 51 (#1274)", async () => {
      stored = makeEventPolicy('event-1', {
        id: 'policy-1',
        voteThresholdType: VoteThresholdType.Supermajority,
        voteThresholdValue: 66,
      });
      datePolicies = [datePolicy('occ-1', { voteThresholdType: VoteThresholdType.Supermajority })];

      await expect(
        update({ voteThresholdType: VoteThresholdType.FixedCount, voteThresholdValue: 3 }),
      ).rejects.toMatchObject({
        status: 400,
        response: {
          code: 'EVENT_POLICY_INVALID',
          message: t('errors.event_policy.threshold_percent_too_low', { min: 51, max: 100 }),
          occurrenceIds: ['occ-1'],
        },
      });

      expect(tx.eventPolicy.update).not.toHaveBeenCalled();
    });

    // The event's own policy is no date's, so its refusal names none (#1274).
    it("names no date when the event's own policy is the one refused (#1274)", async () => {
      const refusal = await update({
        voteThresholdType: VoteThresholdType.Supermajority,
        voteThresholdValue: 50,
      }).catch((error: unknown) => error);

      expect(refusal).toMatchObject({ status: 400, response: { code: 'EVENT_POLICY_INVALID' } });
      expect((refusal as { response: object }).response).not.toHaveProperty('occurrenceIds');
    });

    // 150 is a fine count for the event's FixedCount, but the date reads it as
    // its Supermajority percentage, which no vote can reach.
    it("refuses an event value that a date's percentage threshold would read as above 100 (#796)", async () => {
      datePolicies = [datePolicy('occ-1', { voteThresholdType: VoteThresholdType.Supermajority })];

      await expect(
        update({ voteThresholdType: VoteThresholdType.FixedCount, voteThresholdValue: 150 }),
      ).rejects.toMatchObject({
        status: 400,
        response: {
          code: 'EVENT_POLICY_INVALID',
          message: t('errors.event_policy.threshold_percent_too_high', { min: 51, max: 100 }),
          occurrenceIds: ['occ-1'],
        },
      });

      expect(tx.eventPolicy.update).not.toHaveBeenCalled();
    });
  });

  // Reading and posting are set apart but judged together, on the policy the
  // patch leaves: whoever posts must be able to read (#1544).
  describe('the chat access the patch leaves', () => {
    const POST_WIDER = {
      status: 400,
      response: { code: 'EVENT_POLICY_CHAT_POST_WIDER', message: t('errors.event_policy.chat_post_wider') },
    };

    it('refuses narrowing read access alone (#1544)', async () => {
      await expect(update({ chatReadAccess: EventChatAccess.Attending })).rejects.toMatchObject(POST_WIDER);

      expect(tx.eventPolicy.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses post access wider than the stored read access (#1544)', async () => {
      stored = makeEventPolicy('event-1', {
        id: 'policy-1',
        chatReadAccess: EventChatAccess.Attending,
        chatPostAccess: EventChatAccess.Attending,
      });

      await expect(update({ chatPostAccess: EventChatAccess.Responded })).rejects.toMatchObject(POST_WIDER);

      expect(tx.eventPolicy.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('accepts read and post access narrowed together (#1544)', async () => {
      const levels = { chatReadAccess: EventChatAccess.Attending, chatPostAccess: EventChatAccess.Attending };

      await update(levels);

      expect(tx.eventPolicy.update).toHaveBeenCalledWith(expect.objectContaining({ data: levels }));
    });

    // The policy it leaves is judged, so a narrower read access needs post
    // access beside it only when post access would be left wider.
    it('accepts read access narrowed alone, where the stored post access is already as narrow (#1544)', async () => {
      stored = makeEventPolicy('event-1', { id: 'policy-1', chatPostAccess: EventChatAccess.Attending });

      await update({ chatReadAccess: EventChatAccess.Attending });

      expect(tx.eventPolicy.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { chatReadAccess: EventChatAccess.Attending } }),
      );
    });

    it('accepts an unrelated patch on narrowed chat settings (#1544)', async () => {
      stored = makeEventPolicy('event-1', {
        id: 'policy-1',
        chatReadAccess: EventChatAccess.MaybeOrAttending,
        chatPostAccess: EventChatAccess.Attending,
      });

      await update({ allowSpectators: false });

      expect(tx.eventPolicy.update).toHaveBeenCalledWith(expect.objectContaining({ data: { allowSpectators: false } }));
    });

    it('audits the changed chat settings, and names them in the webhook without values (#1544)', async () => {
      await update({ chatEnabled: false, chatReadAccess: EventChatAccess.AllAttendees });

      const [, audited] = emitter.emit.mock.calls.find(([name]) => name === EventPolicyUpdatedEvent.eventName);
      expect(audited.before).toEqual({ id: 'policy-1', chatEnabled: true });
      expect(audited.after).toEqual({ id: 'policy-1', chatEnabled: false });

      const [, webhook] = emitter.emit.mock.calls.find(([name]) => name === WebhookEventType.EventPolicyUpdated);
      expect(webhook.data).toEqual({
        eventId: 'event-1',
        householdId: null,
        policyId: 'policy-1',
        changedFields: ['chatEnabled'],
      });
    });
  });

  // A patch is judged against every date's own restrictions, under the lock,
  // as it leaves the event's: its override scope and its restrictions. The
  // host changes the dates in the way first, rather than losing what they set
  // (#796).
  describe("the dates' restrictions against the override scope the patch leaves", () => {
    beforeEach(() => {
      // Every platform id sent matches a row.
      const countIds = (args: { where: { id: { in: string[] } } }) => Promise.resolve(args.where.id.in.length);
      tx.platform.count.mockImplementation(countIds as never);
    });

    /** The refusal naming the dates past the scope: by id for a client, by count in the message. */
    const exceedsScope = (occurrenceIds: string[]) => ({
      status: 400,
      response: {
        code: 'EVENT_POLICY_OCCURRENCES_EXCEED_SCOPE',
        message: t('errors.event_policy.occurrences_exceed_scope', { count: occurrenceIds.length }),
        occurrenceIds,
      },
    });

    it('refuses a tighter scope while an occurrence goes past it, naming the occurrence (#796)', async () => {
      datePolicies = [
        datePolicy('occ-1', { platformTypesUnrestricted: true }),
        datePolicy('occ-2', { gameAdditionMode: GameAdditionMode.HostOnly }),
      ];

      await expect(update({ occurrenceOverrideScope: OccurrenceOverrideScope.TightenOnly })).rejects.toMatchObject(
        exceedsScope(['occ-1']),
      );

      expect(tx.eventPolicy.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it("refuses narrowing the event's platforms below what a TightenOnly occurrence sets (#796)", async () => {
      stored = makeEventPolicy('event-1', {
        id: 'policy-1',
        occurrenceOverrideScope: OccurrenceOverrideScope.TightenOnly,
      });
      lists = { types: [], platformIds: ['plat-1', 'plat-2'], categoryIds: [] };
      datePolicies = [datePolicy('occ-1', { allowedPlatformIds: ['plat-2'] })];

      await expect(update({ allowedPlatformIds: ['plat-1'] })).rejects.toMatchObject(exceedsScope(['occ-1']));

      expect(tx.eventPolicy.update).not.toHaveBeenCalled();
      expect(tx.eventPolicyPlatform.deleteMany).not.toHaveBeenCalled();
    });

    it('allows a tighter scope once the occurrences fit (#796)', async () => {
      lists = { types: [PlatformType.PC, PlatformType.Tabletop], platformIds: [], categoryIds: [] };
      datePolicies = [datePolicy('occ-1', { allowedPlatformTypes: [PlatformType.Tabletop] })];

      await update({ occurrenceOverrideScope: OccurrenceOverrideScope.TightenOnly });

      expect(tx.eventPolicy.update).toHaveBeenCalledWith({
        where: { eventId: 'event-1', AND: ceiling(ResourceType.EventPolicy, Action.update) },
        data: { occurrenceOverrideScope: OccurrenceOverrideScope.TightenOnly },
      });
    });
  });

  // The route's guard passes anyone holding update:event_policy on any event.
  // The policy is read under this event's update ceiling before the patch is
  // judged, so a caller it doesn't reach finds no row and gets 403, never a
  // 400 that tells them what this event's policy holds (#796).
  it('answers 403 to a caller outside the update ceiling before judging the patch (#796)', async () => {
    stored = null;

    // Invalid against the stored policy, which holds no threshold value.
    await expect(update({ voteThresholdType: VoteThresholdType.Supermajority })).rejects.toThrow(
      new ForbiddenException(t('common.forbidden.update')),
    );

    expect(tx.eventPolicy.findUnique).toHaveBeenCalledTimes(1);
    expect(tx.eventPolicy.findUnique).toHaveBeenCalledWith({
      where: { eventId: 'event-1', AND: ceiling(ResourceType.EventPolicy, Action.update) },
      include: POLICY_VIEW_INCLUDE,
    });
    expect(tx.eventOccurrencePolicy.findMany).not.toHaveBeenCalled();
    expect(tx.eventPolicy.update).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
    // The 403 it raised is the route's answer, not a failure (#238).
    expect(errorLog).not.toHaveBeenCalled();
  });

  // The route's guard passes on a type-level check; the row's own grant, the
  // event role's or the household's, is checked under the lock and enforced
  // again in the write (#796).
  it('updates under the update:event_policy ceiling and answers 403 when the row is outside it, logged at debug (#238)', async () => {
    const dto = { allowSpectators: false };

    await update(dto);

    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
      ResourceType.EventPolicy,
      Action.update,
      'allowSpectators',
    );
    expect(tx.eventPolicy.update).toHaveBeenCalledWith({
      where: { eventId: 'event-1', AND: ceiling(ResourceType.EventPolicy, Action.update) },
      data: dto,
    });

    emitter.emit.mockClear();
    tx.eventPolicy.update.mockRejectedValue(dependentRecordNotFound());

    await expect(update(dto)).rejects.toThrow(new ForbiddenException(t('common.forbidden.update')));
    expect(emitter.emit).not.toHaveBeenCalled();
    expect(debugLog).toHaveBeenCalledWith('Updating the policy of event event-1: the scoped write matched no row');
    expect(errorLog).not.toHaveBeenCalled();
  });

  // An organizer may change one setting of the policy and no other, so the row
  // has to fall under the ceiling of every field sent, lists included. A clause
  // two fields share is kept once (#2008).
  it('asks for a ceiling for each field sent, and reads and writes under all of them (#2008)', async () => {
    abilityService.getCurrentResourceConditions.mockImplementation(ceilingByField);
    stored = makeEventPolicy('event-1', { id: 'policy-1' });

    await update({ allowSpectators: false, maxAttendees: 6, allowedPlatformIds: [] });

    const underEach = {
      eventId: 'event-1',
      AND: [
        { ceiling: 'update:EventPolicy' },
        { field: 'allowSpectators' },
        { field: 'maxAttendees' },
        { field: 'allowedPlatformIds' },
      ],
    };
    expect(tx.eventPolicy.findUnique.mock.calls[0][0].where).toEqual(underEach);
    expect(tx.eventPolicy.update.mock.calls[0][0].where).toEqual(underEach);
  });

  // An `AND` of nothing filters nothing, so with no field the read would find
  // any event's policy. Both routes refuse an empty patch before it gets here.
  it('refuses to read the policy for no fields (#2008)', async () => {
    await expect(service['readPolicyToUpdate'](tx as never, 'event-1', [])).rejects.toThrow(
      'No field to check the update of the policy of event event-1 for',
    );
    expect(tx.eventPolicy.findUnique).not.toHaveBeenCalled();
  });

  it('still logs an unexpected failure with its message and stack, and rethrows it unchanged (#238)', async () => {
    const failure = new Error('db down');
    tx.eventPolicy.update.mockRejectedValue(failure);

    await expect(update({ allowSpectators: false })).rejects.toBe(failure);
    expect(errorLog).toHaveBeenCalledWith('Error updating the policy of event event-1: db down', failure.stack);
  });

  // Only a client error is a refusal: a 5xx `HttpException` is a server
  // failure, and still gets the error log (#238).
  it('logs a 5xx HttpException as a failure', async () => {
    const failure = new InternalServerErrorException();
    tx.eventPolicy.update.mockRejectedValue(failure);

    await expect(update({ allowSpectators: false })).rejects.toBe(failure);
    expect(errorLog).toHaveBeenCalledWith(
      `Error updating the policy of event event-1: ${failure.message}`,
      failure.stack,
    );
  });

  // A writer who may change the policy but not read it, such as an API key
  // granted update:event_policy alone, still writes, and is answered null.
  it('answers with the policy read under the read ceiling, null when the caller cannot read it (#796)', async () => {
    readable = makeEventPolicy('event-1', { id: 'policy-1', allowSpectators: false });

    await expect(update({ allowSpectators: false })).resolves.toEqual(asView(readable));
    expect(tx.eventPolicy.findUnique).toHaveBeenLastCalledWith({
      where: { eventId: 'event-1', AND: ceiling(ResourceType.EventPolicy, Action.read) },
      include: POLICY_VIEW_INCLUDE,
    });

    emitter.emit.mockClear();
    readable = null;

    await expect(update({ allowSpectators: false })).resolves.toBeNull();
    expect(tx.eventPolicy.update).toHaveBeenCalledTimes(2);
  });

  it('emits one EventPolicyUpdatedEvent carrying only the changed columns (#728)', async () => {
    await update({ gameAdditionMode: GameAdditionMode.RequiresVote, allowSpectators: true });

    const domainEmits = emitter.emit.mock.calls.filter(([name]) => name === EventPolicyUpdatedEvent.eventName);
    expect(domainEmits).toHaveLength(1);
    const [name, emitted] = domainEmits[0];
    expect(name).toBe(EventPolicyUpdatedEvent.eventName);
    expect(emitted).toBeInstanceOf(EventPolicyUpdatedEvent);
    expect(emitted.action).toBe('update');
    expect(emitted.subject).toBe(ResourceType.EventPolicy);
    expect(emitted.subjectId).toBe('policy-1');
    expect(emitted.eventId).toBe('event-1');
    expect(emitted.before).toEqual({ id: 'policy-1', gameAdditionMode: GameAdditionMode.Direct });
    expect(emitted.after).toEqual({ id: 'policy-1', gameAdditionMode: GameAdditionMode.RequiresVote });
  });

  // Names only: `data` is copied verbatim to a URL the subscriber controls (#796).
  it('sends event.policy.updated.v1 with the changed field names and no values (#796)', async () => {
    tx.event.findUnique.mockResolvedValue(makeEvent({ id: 'event-1', householdId: 'hh-1' }));

    await update({ gameAdditionMode: GameAdditionMode.RequiresVote, allowSpectators: true });

    expect(emitter.emit).toHaveBeenCalledWith(WebhookEventType.EventPolicyUpdated, {
      subjectId: 'policy-1',
      householdId: 'hh-1',
      data: { eventId: 'event-1', householdId: 'hh-1', policyId: 'policy-1', changedFields: ['gameAdditionMode'] },
    });
    expect(JSON.stringify(emitter.emit.mock.calls.at(-1))).not.toContain(GameAdditionMode.RequiresVote);
  });

  // A form that re-sends what it loaded changes nothing, so it writes no
  // audit entry and sends no webhook (#728).
  it('emits nothing, neither the audit event nor the webhook, when the patch changes no value (#728)', async () => {
    await update({ gameAdditionMode: GameAdditionMode.Direct, allowSpectators: true });

    expect(tx.eventPolicy.update).toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  /**
   * #1268. The allowed lists are not columns: a list sent replaces the stored
   * one, an empty one clears it, and one left out stays.
   */
  describe('the allowed lists', () => {
    beforeEach(() => {
      lists = { types: [PlatformType.Tabletop], platformIds: ['plat-1'], categoryIds: ['cat-1', 'cat-2'] };
      // Every id sent matches a row, unless a test says otherwise.
      const countIds = (args: { where: { id: { in: string[] } } }) => Promise.resolve(args.where.id.in.length);
      tx.platform.count.mockImplementation(countIds as never);
      tx.category.count.mockImplementation(countIds as never);
    });

    const webhookFields = () =>
      emitter.emit.mock.calls.find(([name]) => name === WebhookEventType.EventPolicyUpdated)?.[1].data.changedFields;

    it('replaces a list it is sent and keeps one it is not (#1268)', async () => {
      await update({ allowedPlatformIds: ['plat-2'] });

      expect(tx.eventPolicyPlatform.deleteMany).toHaveBeenCalledWith({ where: { eventPolicyId: 'policy-1' } });
      expect(tx.eventPolicyPlatform.createMany).toHaveBeenCalledWith({
        data: [{ eventPolicyId: 'policy-1', platformId: 'plat-2' }],
      });
      expect(tx.eventPolicyPlatformType.deleteMany).not.toHaveBeenCalled();
      expect(tx.eventPolicyCategory.deleteMany).not.toHaveBeenCalled();
    });

    it('clears a list sent empty (#1268)', async () => {
      await update({ allowedCategoryIds: [] });

      expect(tx.eventPolicyCategory.deleteMany).toHaveBeenCalledWith({ where: { eventPolicyId: 'policy-1' } });
      expect(tx.eventPolicyCategory.createMany).toHaveBeenCalledWith({ data: [] });
    });

    it('checks the ids it is sent exist, in the transaction, before writing (#1268)', async () => {
      tx.platform.count.mockResolvedValue(0 as never);

      await expect(update({ allowedPlatformIds: ['nope'] })).rejects.toMatchObject({
        status: 400,
        response: { code: 'EVENT_POLICY_UNKNOWN_REFERENCE', message: t('errors.event_policy.unknown_platform') },
      });

      expect(tx.platform.count).toHaveBeenCalledWith({ where: { id: { in: ['nope'] } } });
      expect(tx.eventPolicy.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('serves the lists it holds after the write as ids and types (#1268)', async () => {
      readable = makeEventPolicy('event-1', { id: 'policy-1' });

      await expect(update({ allowedPlatformIds: ['plat-2'] })).resolves.toEqual(asView(readable, lists));
    });

    // The audit entry records the list as it is stored and served, deduplicated
    // and sorted, so its before and after compare by value whatever order the
    // request sent (#1268).
    it('emits once for a patch that changes only a list, naming the list as it is stored (#1268)', async () => {
      await update({ allowedPlatformTypes: [PlatformType.Tabletop, PlatformType.PC, PlatformType.Tabletop] });

      const [, emitted] = emitter.emit.mock.calls.find(([name]) => name === EventPolicyUpdatedEvent.eventName) ?? [];
      expect(emitted.before).toEqual({ id: 'policy-1', allowedPlatformTypes: [PlatformType.Tabletop] });
      expect(emitted.after).toEqual({
        id: 'policy-1',
        allowedPlatformTypes: [PlatformType.PC, PlatformType.Tabletop],
      });
      expect(webhookFields()).toEqual(['allowedPlatformTypes']);
      expect(emitter.emit).toHaveBeenCalledTimes(2);
    });

    // The lists aren't columns, so a patch that changes only a list leaves
    // the row's own update with no column to write, and Prisma moves
    // updatedAt only when it writes one (#1268).
    it("moves the policy's updatedAt for a patch that changes only a list, and not for one that changes none (#1268)", async () => {
      await update({ allowedPlatformIds: ['plat-2'] });

      expect(tx.eventPolicy.update).toHaveBeenLastCalledWith({
        where: { eventId: 'event-1', AND: ceiling(ResourceType.EventPolicy, Action.update) },
        data: { updatedAt: expect.any(Date) },
      });

      emitter.emit.mockClear();
      await update({ allowedPlatformIds: ['plat-1'] });

      expect(tx.eventPolicy.update).toHaveBeenLastCalledWith({
        where: { eventId: 'event-1', AND: ceiling(ResourceType.EventPolicy, Action.update) },
        data: {},
      });
    });

    it('names a changed list beside a changed column (#1268)', async () => {
      await update({ allowSpectators: false, allowedCategoryIds: ['cat-3'] });

      expect(webhookFields()).toEqual(['allowSpectators', 'allowedCategoryIds']);
    });

    // A form that re-sends what it loaded changes nothing, in whatever order
    // its lists come back (#728, #1268).
    it('emits nothing for a list re-sent unchanged, in any order, and rewrites nothing (#1268)', async () => {
      await update({ allowedCategoryIds: ['cat-2', 'cat-1'], allowedPlatformTypes: [PlatformType.Tabletop] });

      expect(emitter.emit).not.toHaveBeenCalled();
      expect(tx.eventPolicyCategory.deleteMany).not.toHaveBeenCalled();
      expect(tx.eventPolicyPlatformType.deleteMany).not.toHaveBeenCalled();
    });
  });

  it('answers 400 for an empty body (#796)', async () => {
    await expect(update({})).rejects.toThrow(new BadRequestException(t('common.at_least_one_field')));
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  /**
   * #796. A date's own policy changes under the event policy's grant: it is
   * the event's policy with overrides. `null` and an empty list hand a field
   * back to the event's, and the row is made on the date's first write.
   */
  describe('updateOccurrencePolicy', () => {
    /** The date's policy before the write, as it is served; null before its first write. */
    let dateStored: OccurrencePolicyView | null;

    /** The row the date's upsert returned. */
    let upserted: EventOccurrencePolicy | undefined;

    /** Whether the caller may read the event's policy, and with it the date's. */
    let canRead: boolean;

    const updateDate = (dto: UpdateOccurrencePolicyDto, occurrenceId = 'occ-1') =>
      service.updateOccurrencePolicy('event-1', occurrenceId, dto);

    /** A date's row without its lists, as an upsert returns it. */
    const rowOf = (view: OccurrencePolicyView) =>
      Object.fromEntries(
        Object.entries(view).filter(
          ([key]) => !['allowedPlatformTypes', 'allowedPlatformIds', 'allowedCategoryIds'].includes(key),
        ),
      ) as EventOccurrencePolicy;

    const domainEmit = () =>
      emitter.emit.mock.calls.find(([name]) => name === OccurrencePolicyUpdatedEvent.eventName)?.[1];
    const webhookEmit = () =>
      emitter.emit.mock.calls.find(([name]) => name === WebhookEventType.EventPolicyUpdated)?.[1];

    beforeEach(() => {
      dateStored = null;
      upserted = undefined;
      canRead = true;

      tx.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1' } as never);
      tx.eventOccurrencePolicy.findUnique.mockImplementation((() =>
        Promise.resolve(dateStored && withDateJoinRows(dateStored))) as never);
      tx.eventOccurrencePolicy.upsert.mockImplementation(((args: {
        create: Partial<EventOccurrencePolicy>;
        update: Partial<EventOccurrencePolicy>;
      }) => {
        upserted = dateStored
          ? { ...rowOf(dateStored), ...args.update }
          : { ...makeEventOccurrencePolicy('occ-1', { id: 'occ-policy-1' }), ...args.create };

        return Promise.resolve(upserted);
      }) as never);
      tx.eventOccurrencePolicy.findUniqueOrThrow.mockImplementation((() =>
        Promise.resolve(
          withDateJoinRows({
            ...(upserted as EventOccurrencePolicy),
            allowedPlatformTypes: dateStored?.allowedPlatformTypes ?? [],
            allowedPlatformIds: dateStored?.allowedPlatformIds ?? [],
            allowedCategoryIds: dateStored?.allowedCategoryIds ?? [],
          }),
        )) as never);
      tx.eventPolicy.count.mockImplementation((() => Promise.resolve(canRead ? 1 : 0)) as never);

      // Every id sent matches a row, unless a test says otherwise.
      const countIds = (args: { where: { id: { in: string[] } } }) => Promise.resolve(args.where.id.in.length);
      tx.platform.count.mockImplementation(countIds as never);
      tx.category.count.mockImplementation(countIds as never);
    });

    // The grant is checked right after the lock, before anything that could
    // answer 404 or 400, so a caller without it can't learn which dates are
    // the event's or what their policies hold. The date's lists are rewritten
    // before the read back, so the answer serves them as written (#796).
    it('locks the event, checks the grant, then the date, and judges the merged date before writing (#796)', async () => {
      const order: string[] = [];
      const record =
        <T>(label: string, answer: () => T) =>
        () => {
          order.push(label);
          return Promise.resolve(answer());
        };

      tx.$queryRaw.mockImplementation(record('lock', () => []) as never);
      tx.eventPolicy.findUnique.mockImplementation(
        record('read policy', () => stored && withJoinRows(stored, lists)) as never,
      );
      tx.eventOccurrence.findUnique.mockImplementation(record('find date', () => ({ id: 'occ-1' })) as never);
      tx.eventOccurrencePolicy.findUnique.mockImplementation(record('read date policy', () => null) as never);
      tx.platform.count.mockImplementation(record('check references', () => 1) as never);
      tx.eventOccurrencePolicy.upsert.mockImplementation(
        record('upsert', () => makeEventOccurrencePolicy('occ-1', { id: 'occ-policy-1' })) as never,
      );
      tx.occurrencePolicyPlatform.deleteMany.mockImplementation(record('delete list', () => ({ count: 0 })) as never);
      tx.occurrencePolicyPlatform.createMany.mockImplementation(record('create list', () => ({ count: 1 })) as never);
      tx.eventPolicy.count.mockImplementation(record('check read', () => 1) as never);
      tx.eventOccurrencePolicy.findUniqueOrThrow.mockImplementation(
        record('read back', () => withDateJoinRows(datePolicy('occ-1', { id: 'occ-policy-1' }))) as never,
      );

      await updateDate({ gameAdditionMode: GameAdditionMode.HostOnly, allowedPlatformIds: ['plat-1'] });

      expect(rawQueryText(tx.$queryRaw.mock.calls[0][0])).toMatch(
        /^SELECT id FROM events WHERE id = \? FOR NO KEY UPDATE$/,
      );
      expect(order).toEqual([
        'lock',
        'read policy',
        'find date',
        'read date policy',
        'check references',
        'upsert',
        'delete list',
        'create list',
        'check read',
        'read back',
      ]);
      expect(tx.eventPolicy.findUnique).toHaveBeenCalledWith({
        where: { eventId: 'event-1', AND: ceiling(ResourceType.EventPolicy, Action.update) },
        include: POLICY_VIEW_INCLUDE,
      });
      expect(tx.eventOccurrencePolicy.findUnique).toHaveBeenCalledWith({
        where: { occurrenceId: 'occ-1' },
        include: POLICY_VIEW_INCLUDE,
      });
    });

    // The "no restriction" flags are the date's own, and no column of the
    // event's policy, so only a permission bound to no field covers them.
    it("asks for a ceiling on the event's policy for each field sent (#2008)", async () => {
      abilityService.getCurrentResourceConditions.mockImplementation(ceilingByField);

      await updateDate({ gameAdditionMode: GameAdditionMode.HostOnly, platformsUnrestricted: true });

      expect(tx.eventPolicy.findUnique.mock.calls[0][0].where).toEqual({
        eventId: 'event-1',
        AND: [{ ceiling: 'update:EventPolicy' }, { field: 'gameAdditionMode' }, { field: 'platformsUnrestricted' }],
      });
    });

    it("creates the date's policy row on its first write (#796)", async () => {
      await updateDate({ gameAdditionMode: GameAdditionMode.HostOnly });

      expect(tx.eventOccurrencePolicy.upsert).toHaveBeenCalledWith({
        where: { occurrenceId: 'occ-1' },
        create: { occurrenceId: 'occ-1', gameAdditionMode: GameAdditionMode.HostOnly },
        update: { gameAdditionMode: GameAdditionMode.HostOnly },
      });
    });

    it('answers 404 for a date of another event (#796)', async () => {
      tx.eventOccurrence.findUnique.mockResolvedValue(null as never);

      await expect(updateDate({ gameAdditionMode: GameAdditionMode.HostOnly }, 'occ-9')).rejects.toThrow(
        new NotFoundException(t('errors.occurrence.not_found', { occurrenceId: 'occ-9', eventId: 'event-1' })),
      );

      expect(tx.eventOccurrence.findUnique).toHaveBeenCalledWith({
        where: { id: 'occ-9', eventId: 'event-1' },
        select: { id: true },
      });
      expect(tx.eventOccurrencePolicy.upsert).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      // The 404 it raised is the route's answer, not a failure (#238).
      expect(errorLog).not.toHaveBeenCalled();
    });

    // An organizer holds update:event_occurrence but not update:event_policy,
    // so the event's policy is outside their update ceiling. They are refused
    // before the date is looked up, so a 404 can't tell them which dates are
    // the event's (#796).
    it('refuses an organizer, who may edit the date but not its policy (#796)', async () => {
      stored = null;
      tx.eventOccurrence.findUnique.mockResolvedValue(null as never);

      await expect(updateDate({ gameAdditionMode: GameAdditionMode.HostOnly })).rejects.toThrow(
        new ForbiddenException(t('common.forbidden.update')),
      );

      expect(tx.eventOccurrence.findUnique).not.toHaveBeenCalled();
      expect(tx.eventOccurrencePolicy.upsert).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('still logs an unexpected failure with its message and stack, and rethrows it unchanged (#238)', async () => {
      const failure = new Error('db down');
      tx.eventOccurrencePolicy.upsert.mockRejectedValue(failure);

      await expect(updateDate({ gameAdditionMode: GameAdditionMode.HostOnly })).rejects.toBe(failure);
      expect(errorLog).toHaveBeenCalledWith(
        'Error updating the policy of date occ-1 of event event-1: db down',
        failure.stack,
      );
    });

    // The date's threshold type is folded over the event's value, which is
    // null here, so a resolve would have no number to count against (#796).
    it('refuses a date override whose effective vote threshold needs a value neither sets (#796)', async () => {
      await expect(updateDate({ voteThresholdType: VoteThresholdType.Supermajority })).rejects.toMatchObject({
        status: 400,
        response: { code: 'EVENT_POLICY_INVALID', message: t('errors.event_policy.threshold_value_required') },
      });

      expect(tx.eventOccurrencePolicy.upsert).not.toHaveBeenCalled();
    });

    it("accepts a date's threshold type whose value the event's policy holds (#796)", async () => {
      stored = makeEventPolicy('event-1', { id: 'policy-1', voteThresholdValue: 66 });

      await updateDate({ voteThresholdType: VoteThresholdType.Supermajority });

      expect(tx.eventOccurrencePolicy.upsert).toHaveBeenCalled();
    });

    // The date reads the event's count of 3 as its Supermajority percentage,
    // which is less than half of the votes (#1274).
    it('refuses a date policy edit whose Supermajority inherits a FixedCount below 51 from the event (#1274)', async () => {
      stored = makeEventPolicy('event-1', {
        id: 'policy-1',
        voteThresholdType: VoteThresholdType.FixedCount,
        voteThresholdValue: 3,
      });

      await expect(updateDate({ voteThresholdType: VoteThresholdType.Supermajority })).rejects.toMatchObject({
        status: 400,
        response: {
          code: 'EVENT_POLICY_INVALID',
          message: t('errors.event_policy.threshold_percent_too_low', { min: 51, max: 100 }),
        },
      });

      expect(tx.eventOccurrencePolicy.upsert).not.toHaveBeenCalled();
    });

    it("null clears an override, so the date takes the event's (#796)", async () => {
      dateStored = datePolicy('occ-1', { id: 'occ-policy-1', maxAttendees: 4 });

      await updateDate({ maxAttendees: null });

      expect(tx.eventOccurrencePolicy.upsert).toHaveBeenCalledWith({
        where: { occurrenceId: 'occ-1' },
        create: { occurrenceId: 'occ-1', maxAttendees: null },
        update: { maxAttendees: null },
      });
      expect(domainEmit().before).toEqual({ id: 'occ-policy-1', maxAttendees: 4 });
      expect(domainEmit().after).toEqual({ id: 'occ-policy-1', maxAttendees: null });
    });

    // The audit entry is filed on the date, and the webhook goes to the readers
    // of the event's policy, naming the date (#796, #728).
    it("emits OccurrencePolicyUpdatedEvent and the webhook with the date's id, only when a value changed (#796)", async () => {
      tx.event.findUnique.mockResolvedValue(makeEvent({ id: 'event-1', householdId: 'hh-1' }));
      dateStored = datePolicy('occ-1', { id: 'occ-policy-1' });

      await updateDate({ gameAdditionMode: GameAdditionMode.HostOnly, allowSpectators: null });

      const emitted = domainEmit();
      expect(emitted).toBeInstanceOf(OccurrencePolicyUpdatedEvent);
      expect(emitted.action).toBe('update');
      expect(emitted.subject).toBe(ResourceType.EventOccurrence);
      expect(emitted.subjectId).toBe('occ-1');
      expect(emitted.eventId).toBe('event-1');
      expect(emitted.before).toEqual({ id: 'occ-policy-1', gameAdditionMode: null });
      expect(emitted.after).toEqual({ id: 'occ-policy-1', gameAdditionMode: GameAdditionMode.HostOnly });
      expect(webhookEmit()).toEqual({
        subjectId: 'policy-1',
        householdId: 'hh-1',
        data: {
          eventId: 'event-1',
          householdId: 'hh-1',
          policyId: 'policy-1',
          eventOccurrenceId: 'occ-1',
          changedFields: ['gameAdditionMode'],
        },
      });
      expect(JSON.stringify(webhookEmit())).not.toContain(GameAdditionMode.HostOnly);
      expect(emitter.emit).toHaveBeenCalledTimes(2);

      emitter.emit.mockClear();
      dateStored = datePolicy('occ-1', { id: 'occ-policy-1', gameAdditionMode: GameAdditionMode.HostOnly });

      await updateDate({ gameAdditionMode: GameAdditionMode.HostOnly, allowSpectators: null });

      expect(tx.eventOccurrencePolicy.upsert).toHaveBeenCalledTimes(2);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    // A first write that sets only what the date already took from the event
    // changes nothing. It makes no row either: an empty row means what no row
    // means, and it would land with no audit entry (#728, #796).
    it("writes and emits nothing for a date's first write that sets nothing of its own (#728, #796)", async () => {
      await expect(
        updateDate({ maxAttendees: null, platformsUnrestricted: false, allowedPlatformIds: [] }),
      ).resolves.toBeNull();

      expect(tx.eventOccurrencePolicy.upsert).not.toHaveBeenCalled();
      expect(tx.occurrencePolicyPlatform.deleteMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    // A date's own policy is its host's upkeep, as the event's is, so a
    // cancelled event takes it too (#956).
    describe('on a cancelled or archived event (#956)', () => {
      const AT = new Date('2026-06-01T12:00:00.000Z');

      it('refuses a write to a date of an archived event, writing nothing (#956)', async () => {
        tx.event.findUnique.mockResolvedValue(makeEvent({ id: 'event-1', archivedAt: AT }));

        await expect(updateDate({ maxAttendees: 5 })).rejects.toMatchObject({ status: 400, code: 'EVENT_ARCHIVED' });

        expect(tx.eventOccurrencePolicy.upsert).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(errorLog).not.toHaveBeenCalled();
      });

      // A change to the event's policy can be refused until a date's is put
      // right, and a cancelled event takes the first, so it takes this too.
      it('still changes the policy of a date of a cancelled event (#956)', async () => {
        tx.event.findUnique.mockResolvedValue(makeEvent({ id: 'event-1', cancelledAt: AT }));

        await updateDate({ maxAttendees: 5 });

        expect(tx.eventOccurrencePolicy.upsert).toHaveBeenCalled();
      });

      it("answers 403, not the event's state, to a caller without the grant (#956)", async () => {
        tx.event.findUnique.mockResolvedValue(makeEvent({ id: 'event-1', archivedAt: AT }));
        stored = null;

        await expect(updateDate({ maxAttendees: 5 })).rejects.toBeInstanceOf(ForbiddenException);
      });
    });

    describe("the event's override scope", () => {
      it("refuses a date's override that goes past the event's TightenOnly scope (#796)", async () => {
        stored = makeEventPolicy('event-1', {
          id: 'policy-1',
          occurrenceOverrideScope: OccurrenceOverrideScope.TightenOnly,
        });
        lists = { types: [PlatformType.Tabletop], platformIds: [], categoryIds: [] };

        await expect(updateDate({ allowedPlatformTypes: [PlatformType.Console] })).rejects.toMatchObject({
          status: 400,
          response: {
            code: 'EVENT_OCCURRENCE_OVERRIDE_NOT_ALLOWED',
            message: t('errors.event_policy.occurrence_override_not_allowed'),
          },
        });

        expect(tx.eventOccurrencePolicy.upsert).not.toHaveBeenCalled();
        expect(tx.occurrencePolicyPlatformType.deleteMany).not.toHaveBeenCalled();
      });

      // The order test above records I/O alone, so it can't see the pure checks
      // swap places. The scope is judged before any id is looked up, so a patch
      // that is past it never learns whether an id exists (#796).
      it('refuses a patch past the scope before it looks up an unknown platform id (#796)', async () => {
        stored = makeEventPolicy('event-1', {
          id: 'policy-1',
          occurrenceOverrideScope: OccurrenceOverrideScope.TightenOnly,
        });
        lists = { types: [PlatformType.Tabletop], platformIds: [], categoryIds: [] };
        tx.platform.count.mockResolvedValue(0);

        await expect(
          updateDate({ allowedPlatformTypes: [PlatformType.Console], allowedPlatformIds: ['no-such-platform'] }),
        ).rejects.toMatchObject({
          status: 400,
          response: { code: 'EVENT_OCCURRENCE_OVERRIDE_NOT_ALLOWED' },
        });

        expect(tx.platform.count).not.toHaveBeenCalled();
      });

      it('accepts a "no platform restriction" flag under Any (#796)', async () => {
        await updateDate({ platformsUnrestricted: true });

        expect(tx.eventOccurrencePolicy.upsert).toHaveBeenCalledWith({
          where: { occurrenceId: 'occ-1' },
          create: { occurrenceId: 'occ-1', platformsUnrestricted: true },
          update: { platformsUnrestricted: true },
        });
      });

      // A flag beside a list of its kind can't both hold, so it is invalid
      // under every scope, None included, and judged on the date the patch
      // leaves: the list already stored counts (#796).
      it('refuses a flag beside a list of its kind as invalid, before the scope, on the merged date (#796)', async () => {
        stored = makeEventPolicy('event-1', { id: 'policy-1', occurrenceOverrideScope: OccurrenceOverrideScope.None });

        await expect(updateDate({ platformsUnrestricted: true, allowedPlatformIds: ['plat-1'] })).rejects.toMatchObject(
          {
            status: 400,
            response: {
              code: 'EVENT_POLICY_INVALID',
              message: t('errors.event_policy.platforms_unrestricted_with_list'),
            },
          },
        );

        stored = makeEventPolicy('event-1', { id: 'policy-1' });
        dateStored = datePolicy('occ-1', { id: 'occ-policy-1', allowedPlatformIds: ['plat-1'] });

        await expect(updateDate({ platformsUnrestricted: true })).rejects.toMatchObject({
          status: 400,
          response: {
            code: 'EVENT_POLICY_INVALID',
            message: t('errors.event_policy.platforms_unrestricted_with_list'),
          },
        });

        expect(tx.eventOccurrencePolicy.upsert).not.toHaveBeenCalled();
      });
    });

    /**
     * #796, #1268. A list sent replaces the date's, an empty one hands the
     * list back to the event's, and one left out stays.
     */
    describe("the date's allowed lists", () => {
      beforeEach(() => {
        dateStored = datePolicy('occ-1', {
          id: 'occ-policy-1',
          allowedPlatformTypes: [PlatformType.Tabletop],
          allowedPlatformIds: ['plat-1'],
        });
      });

      it("replaces a list sent, keeps one left out, and an empty one takes the event's (#796, #1268)", async () => {
        await updateDate({ allowedPlatformIds: [], allowedCategoryIds: ['cat-1'] });

        expect(tx.occurrencePolicyPlatform.deleteMany).toHaveBeenCalledWith({
          where: { occurrencePolicyId: 'occ-policy-1' },
        });
        expect(tx.occurrencePolicyPlatform.createMany).toHaveBeenCalledWith({ data: [] });
        expect(tx.occurrencePolicyCategory.createMany).toHaveBeenCalledWith({
          data: [{ occurrencePolicyId: 'occ-policy-1', categoryId: 'cat-1' }],
        });
        expect(tx.occurrencePolicyPlatformType.deleteMany).not.toHaveBeenCalled();

        expect(domainEmit().before).toEqual({
          id: 'occ-policy-1',
          allowedPlatformIds: ['plat-1'],
          allowedCategoryIds: [],
        });
        expect(domainEmit().after).toEqual({
          id: 'occ-policy-1',
          allowedPlatformIds: [],
          allowedCategoryIds: ['cat-1'],
        });
        expect(webhookEmit().data.changedFields).toEqual(['allowedPlatformIds', 'allowedCategoryIds']);
      });

      // The lists aren't columns, and Prisma moves updatedAt only when it
      // writes one (#1268).
      it("moves the date policy's updatedAt for a patch that changes only a list (#1268)", async () => {
        await updateDate({ allowedPlatformIds: ['plat-2'] });

        expect(tx.eventOccurrencePolicy.upsert).toHaveBeenCalledWith({
          where: { occurrenceId: 'occ-1' },
          create: { occurrenceId: 'occ-1' },
          update: { updatedAt: expect.any(Date) },
        });
      });

      it('checks the ids it is sent exist before writing (#1268)', async () => {
        tx.platform.count.mockResolvedValue(0 as never);

        await expect(updateDate({ allowedPlatformIds: ['nope'] })).rejects.toMatchObject({
          status: 400,
          response: { code: 'EVENT_POLICY_UNKNOWN_REFERENCE', message: t('errors.event_policy.unknown_platform') },
        });

        expect(tx.eventOccurrencePolicy.upsert).not.toHaveBeenCalled();
      });

      // A form that re-sends what it loaded changes nothing, in whatever
      // order its lists come back (#728, #1268).
      it('emits nothing for a list re-sent unchanged, in any order, and rewrites nothing (#1268)', async () => {
        await updateDate({ allowedPlatformIds: ['plat-1', 'plat-1'], allowedPlatformTypes: [PlatformType.Tabletop] });

        expect(tx.occurrencePolicyPlatform.deleteMany).not.toHaveBeenCalled();
        expect(tx.occurrencePolicyPlatformType.deleteMany).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });
    });

    // A writer who may change the policy but not read it, such as an API key
    // granted update:event_policy alone, still writes, and is answered null.
    it("answers with the date's policy read back, null when the caller cannot read the event's policy (#796)", async () => {
      await expect(updateDate({ maxAttendees: 4 })).resolves.toEqual(
        datePolicy('occ-1', { id: 'occ-policy-1', maxAttendees: 4 }),
      );
      expect(tx.eventPolicy.count).toHaveBeenCalledWith({
        where: { eventId: 'event-1', AND: ceiling(ResourceType.EventPolicy, Action.read) },
      });
      expect(tx.eventOccurrencePolicy.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 'occ-policy-1' },
        include: POLICY_VIEW_INCLUDE,
      });

      emitter.emit.mockClear();
      canRead = false;
      tx.eventOccurrencePolicy.findUniqueOrThrow.mockClear();

      await expect(updateDate({ maxAttendees: 5 })).resolves.toBeNull();
      expect(tx.eventOccurrencePolicy.upsert).toHaveBeenCalledTimes(2);
      expect(tx.eventOccurrencePolicy.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it('answers 400 for an empty body (#796)', async () => {
      await expect(updateDate({})).rejects.toThrow(new BadRequestException(t('common.at_least_one_field')));
      expect(db.$transaction).not.toHaveBeenCalled();
    });
  });
});
