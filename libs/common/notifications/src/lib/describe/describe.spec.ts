import { NotificationType, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import type {
  EventCancelledPayload,
  EventRefPayload,
  EventRsvpChangedPayload,
  GameImportedPayload,
  GameRemovedFromEventPayload,
  ImportFailedPayload,
  MailTestResultPayload,
  NominationOutcomePayload,
} from '../interfaces';
import { DESCRIBE_CASES } from './describe-cases.fixture';
import { describeNotification, NOTIFICATION_DESCRIBERS, UNDESCRIBED_NOTIFICATION } from './index';

const BLANK = [null, '', '  '];
const EVENT = { eventId: 'event-1', eventTitle: 'Game night' };

describe('describeNotification (#1608)', () => {
  it('covers every NotificationType', () => {
    const types = Object.values(NotificationType).sort();

    expect(Object.keys(NOTIFICATION_DESCRIBERS).sort()).toEqual(types);
    expect([...new Set(DESCRIBE_CASES.map(({ type }) => type))].sort()).toEqual(types);
  });

  // Strict, so an undefined property isn't taken for a missing one: a client is
  // sent no `body` or `target` key when there is none.
  it.each(DESCRIBE_CASES)('$type: $name', ({ expected, payload, type }) => {
    expect(describeNotification(type, payload)).toStrictEqual(expected);
  });

  // Rows written before #1306 hold no subtitle field at all.
  it.each([
    [NotificationType.GameNominationApproved, 'notifications.game_nomination_approved.title'],
    [NotificationType.GameNominationFailed, 'notifications.game_nomination_failed.title'],
    [NotificationType.GameNominationPassed, 'notifications.game_nomination_passed.title'],
    [NotificationType.GameNominationQuorumNotMet, 'notifications.game_nomination_quorum_not_met.title'],
    [NotificationType.GameNominationRejected, 'notifications.game_nomination_rejected.title'],
  ] as const)('%s written before #1306 names the game by its title alone', (type, key) => {
    const payload: NominationOutcomePayload = JSON.parse(
      '{"eventId":"event-1","nominatedGameTitle":"Root","nominationId":"nomination-1"}',
    );

    expect(describeNotification(type, payload).message.title).toEqual(t(key, { game: 'Root' }));
  });

  it.each(BLANK)('gives a nominated game with the subtitle %j its title alone (#1306)', (nominatedGameSubtitle) => {
    const { message } = describeNotification(NotificationType.GameNominated, {
      ...EVENT,
      nominatedGameSubtitle,
      nominatedGameTitle: 'Root',
      nominationId: 'nomination-1',
    });

    expect(message.title).toEqual(t('notifications.game_nominated.title', { game: 'Root', eventTitle: 'Game night' }));
  });

  it.each(BLANK)('gives an event cancelled with the reason %j no body', (reason) => {
    expect(describeNotification(NotificationType.EventCancelled, { ...EVENT, reason }).message).not.toHaveProperty(
      'body',
    );
  });

  it.each(BLANK)('gives a contribution rejected with the reason %j no body', (rejectionReason) => {
    const { message } = describeNotification(NotificationType.MediaContributionRejected, {
      contributionId: 'contribution-1',
      mediaObjectId: 'media-1',
      reclaimDeadline: null,
      rejectionReason,
      subjectId: 'game-1',
      subjectType: ResourceType.Game,
    });

    expect(message).not.toHaveProperty('body');
  });

  it.each(
    BLANK.flatMap((occurrenceLabel) =>
      (
        [
          NotificationType.EventOccurrenceProposed,
          NotificationType.EventOccurrenceConfirmed,
          NotificationType.EventOccurrenceDeclined,
          NotificationType.EventOccurrenceCanceled,
          NotificationType.EventOccurrenceRescheduled,
        ] as const
      ).map((type) => ({ occurrenceLabel, type })),
    ),
  )('gives $type with the label $occurrenceLabel no body', ({ occurrenceLabel, type }) => {
    const { message } = describeNotification(type, { ...EVENT, occurrenceId: 'occurrence-1', occurrenceLabel });

    expect(message).not.toHaveProperty('body');
  });

  // `toString` is a name every object has, and no status or reason of ours.
  it('gives a changed reply with the status toString no body (#1608)', () => {
    const payload: EventRsvpChangedPayload = JSON.parse(
      '{"changedByName":"Ann","eventId":"event-1","eventTitle":"Game night","status":"toString"}',
    );

    expect(describeNotification(NotificationType.EventRsvpChanged, payload)).toStrictEqual({
      message: {
        title: t('notifications.event_rsvp_changed.title', { changedByName: 'Ann', eventTitle: 'Game night' }),
      },
      target: { kind: 'event', eventId: 'event-1' },
    });
  });

  it('gives a game removed from an event for the reason toString no body (#1608)', () => {
    const payload: GameRemovedFromEventPayload = JSON.parse(
      '{"eventId":"event-1","eventTitle":"Game night","gameSubtitle":null,"gameTitle":"Root",' +
        '"lineupGameId":"lineup-game-1","occurrenceId":null,"reason":"toString"}',
    );

    expect(describeNotification(NotificationType.GameRemovedFromEvent, payload)).toStrictEqual({
      message: { title: t('notifications.game_removed_from_event.title', { game: 'Root', eventTitle: 'Game night' }) },
      target: { kind: 'event', eventId: 'event-1' },
    });
  });

  it('keeps the spaces around a reason someone wrote', () => {
    expect(describeNotification(NotificationType.EventCancelled, { ...EVENT, reason: ' Storm ' }).message.body).toEqual(
      t('notifications.event_cancelled.body', { reason: ' Storm ' }),
    );
  });

  it('throws for a payload that is not there, for the reader to catch', () => {
    const payload: EventCancelledPayload = JSON.parse('null');

    expect(() => describeNotification(NotificationType.EventCancelled, payload)).toThrow(TypeError);
  });

  describe('a payload without something its message or target needs (#1608)', () => {
    // The three say nothing about a name and open nothing. Every other type
    // needs a name or an id, and has neither here.
    it('throws for an empty one, unless the message and target take no name or id', () => {
      const described = Object.values(NotificationType).filter((type) => {
        try {
          describeNotification(type, JSON.parse('{}'));

          return true;
        } catch {
          return false;
        }
      });

      expect(described.sort()).toEqual([
        NotificationType.MailTestResult,
        NotificationType.MediaContributionReclaimExpired,
        NotificationType.MediaContributionRejected,
      ]);
    });

    it.each(['{"eventId":"event-1"}', '{"eventId":"event-1","eventTitle":null}'])('throws for %s', (json) => {
      const payload: EventRefPayload = JSON.parse(json);

      expect(() => describeNotification(NotificationType.EventCreated, payload)).toThrow(TypeError);
    });

    it.each(['{"gameTitle":"Root"}', '{"gameId":null,"gameTitle":"Root"}', '{"gameId":7,"gameTitle":"Root"}'])(
      'throws for %s, which has no game to open',
      (json) => {
        const payload: GameImportedPayload = JSON.parse(json);

        expect(() => describeNotification(NotificationType.GameImported, payload)).toThrow(TypeError);
      },
    );

    it('throws for a nominated game with a subtitle and no title', () => {
      const payload: NominationOutcomePayload = JSON.parse(
        '{"eventId":"event-1","nominatedGameSubtitle":"Second Edition","nominationId":"nomination-1"}',
      );

      expect(() => describeNotification(NotificationType.GameNominationPassed, payload)).toThrow(TypeError);
    });

    it('names the type in the error, and nothing from the payload', () => {
      const payload: NominationOutcomePayload = JSON.parse(
        '{"eventId":"event-1","nominatedGameSubtitle":"Second Edition","nominationId":"nomination-1"}',
      );

      expect(() => describeNotification(NotificationType.GameNominationPassed, payload)).toThrow(
        /^A notification of type GameNominationPassed has a payload lacking something its message or target needs$/,
      );
    });
  });

  // Anything but a marker has no translation, so it isn't shown.
  describe.each([
    ['text', 'connect ECONNREFUSED'],
    ['a plain object', { key: 'mail.test_result.sent' }],
    ['null', null],
    ['nothing', undefined],
  ])('a stored message that is %s (#1608)', (_, stored) => {
    it('is not the body of a failed import', () => {
      const payload: ImportFailedPayload = JSON.parse(JSON.stringify({ batchId: 'batch-1', error: stored }));

      expect(describeNotification(NotificationType.ImportFailed, payload)).toStrictEqual({
        message: { title: t('notifications.import_failed.title') },
        target: { kind: 'importBatch', batchId: 'batch-1' },
      });
    });

    it('is not the body of a test email result', () => {
      const payload: MailTestResultPayload = JSON.parse(
        JSON.stringify({ code: null, message: stored, outcome: 'sent' }),
      );

      expect(describeNotification(NotificationType.MailTestResult, payload)).toStrictEqual({
        message: { title: t('notifications.mail_test_result.title_sent') },
      });
    });
  });

  it('has a title and nothing to open for a notification it cannot describe', () => {
    expect(UNDESCRIBED_NOTIFICATION).toEqual({ message: { title: t('notifications.unknown.title') } });
    expect(Object.keys(UNDESCRIBED_NOTIFICATION)).toEqual(['message']);
  });
});
