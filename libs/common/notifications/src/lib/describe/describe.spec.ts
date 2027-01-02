import { NotificationType, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import type {
  EventCancelledPayload,
  EventChatMessagePayload,
  EventRefPayload,
  EventRsvpChangedPayload,
  EventRsvpReceivedPayload,
  GameImportedPayload,
  GameRemovedFromEventPayload,
  HouseholdInviteAwaitingApprovalPayload,
  ImportFailedPayload,
  MailTestResultPayload,
  NominationOutcomePayload,
  PluginConsentOwedPayload,
  UsernameVariantAssignedPayload,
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
          NotificationType.EventOccurrenceOpened,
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
  it('gives a changed RSVP with the status toString no body (#1608)', () => {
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
    // The two say the same whatever the payload holds, and open nothing. Every
    // other type needs a name, an id or an outcome, and has none here.
    it('throws for an empty one, unless the message and target need nothing from it', () => {
      const described = Object.values(NotificationType).filter((type) => {
        try {
          describeNotification(type, JSON.parse('{}'));

          return true;
        } catch {
          return false;
        }
      });

      expect(described.sort()).toEqual([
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

    // A field that picks which statement the message makes: a row without it
    // must not be shown one of them, which may be false.
    it.each(['{}', '{"outcome":null}', '{"outcome":"queued"}', '{"outcome":"toString"}'])(
      'throws for the mail test result %s, which says neither that it was sent nor that it failed',
      (json) => {
        const payload: MailTestResultPayload = JSON.parse(json);

        expect(() => describeNotification(NotificationType.MailTestResult, payload)).toThrow(TypeError);
      },
    );

    it.each(['', ',"attendeeName":""', ',"attendeeName":7'])(
      'throws for an RSVP with %j for its attendee, which does not say they have no account',
      (attendee) => {
        const payload: EventRsvpReceivedPayload = JSON.parse(
          `{"eventId":"event-1","eventTitle":"Game night"${attendee}}`,
        );

        expect(() => describeNotification(NotificationType.EventRsvpReceived, payload)).toThrow(TypeError);
      },
    );

    it.each(['', ',"usernameChangeAllowed":null', ',"usernameChangeAllowed":"true"'])(
      'throws for a username variant with %j for whether it can be changed',
      (allowed) => {
        const payload: UsernameVariantAssignedPayload = JSON.parse(
          `{"requestedUsername":"robin","username":"robin2"${allowed}}`,
        );

        expect(() => describeNotification(NotificationType.UsernameVariantAssigned, payload)).toThrow(TypeError);
      },
    );

    // `consentScope` picks between a household's title and a user's, so a row
    // without one it knows must not be shown either (#1645).
    it.each([
      NotificationType.PluginUpdateStaged,
      NotificationType.PluginUpdateActivated,
      NotificationType.PluginReviewPending,
    ])('%s: refuses a plugin consent payload whose consent scope is neither household nor user (#1645)', (type) => {
      const payload: PluginConsentOwedPayload = JSON.parse(
        '{"pluginName":"Demo Sink","pluginSlug":"acme.demo-sink","version":"2.0.0","consentScope":"server","permissionSlugs":[]}',
      );

      expect(() => describeNotification(type, payload)).toThrow(
        /^A notification's payload has no consentScope its message can be worked out from$/,
      );
    });

    // `householdName` doesn't pick between statements: its absence fails the
    // completeness check, as for any other title argument (#1645).
    it.each([
      NotificationType.PluginUpdateStaged,
      NotificationType.PluginUpdateActivated,
      NotificationType.PluginReviewPending,
    ])('%s: refuses a household plugin consent payload with no householdName (#1645)', (type) => {
      const payload: PluginConsentOwedPayload = JSON.parse(
        '{"pluginName":"Demo Sink","pluginSlug":"acme.demo-sink","version":"2.0.0","consentScope":"household",' +
          '"householdId":"household-1","permissionSlugs":[]}',
      );

      expect(() => describeNotification(type, payload)).toThrow(
        /^A notification of type Plugin\w+ has a payload lacking something its message or target needs$/,
      );
    });

    it.each([
      NotificationType.PluginUpdateStaged,
      NotificationType.PluginUpdateActivated,
      NotificationType.PluginReviewPending,
    ])('%s: refuses a household plugin consent payload with no householdId (#1645)', (type) => {
      const payload: PluginConsentOwedPayload = JSON.parse(
        '{"pluginName":"Demo Sink","pluginSlug":"acme.demo-sink","version":"2.0.0","consentScope":"household",' +
          '"householdName":"The Meeples","permissionSlugs":[]}',
      );

      expect(() => describeNotification(type, payload)).toThrow(TypeError);
    });

    it.each(['', ',"inviteeName":null', ',"inviteeEmail":null'])(
      'throws for an invite awaiting approval with %j for its invitee, which does not say it names nobody',
      (invitee) => {
        const payload: HouseholdInviteAwaitingApprovalPayload = JSON.parse(
          `{"householdId":"household-1","householdName":"The Den","inviteId":"invite-1","inviterName":"Ann"${invitee}}`,
        );

        expect(() => describeNotification(NotificationType.HouseholdInviteAwaitingApproval, payload)).toThrow(
          TypeError,
        );
      },
    );

    // Any of these would be shown as `[object Object]`, `true` or the like.
    it.each(['{"text":"Game night"}', '["Game night"]', 'true'])('throws for the event title %s', (eventTitle) => {
      const payload: EventRefPayload = JSON.parse(`{"eventId":"event-1","eventTitle":${eventTitle}}`);

      expect(() => describeNotification(NotificationType.EventCreated, payload)).toThrow(TypeError);
    });

    it('throws for a nominated game with a subtitle and a title that is not text', () => {
      const payload: NominationOutcomePayload = JSON.parse(
        '{"eventId":"event-1","nominatedGameSubtitle":"Second Edition","nominatedGameTitle":{"text":"Root"},' +
          '"nominationId":"nomination-1"}',
      );

      expect(() => describeNotification(NotificationType.GameNominationPassed, payload)).toThrow(TypeError);
    });

    // The one target value that is a number, and only where it is one a chat
    // message can have (#1551).
    describe.each([NotificationType.EventChatMention, NotificationType.EventChatReply])('%s', (type) => {
      const chatPayload = (override: Record<string, unknown>): EventChatMessagePayload =>
        JSON.parse(
          JSON.stringify({
            ...EVENT,
            authorId: 'user-1',
            authorName: 'Ann',
            chatMessageId: 'message-1',
            chatMessageSequence: 7,
            ...override,
          }),
        );

      // Control: the payload the others change is one that is described.
      it('opens a whole number of at least 1', () => {
        expect(describeNotification(type, chatPayload({ chatMessageSequence: 1 })).target).toEqual({
          kind: 'event',
          eventId: 'event-1',
          chatMessageId: 'message-1',
          chatMessageSequence: 1,
        });
      });

      it.each<[string, unknown]>([
        ['text', '7'],
        ['a fraction', 1.5],
        ['zero', 0],
        ['negative', -1],
        ['null', null],
        ['missing', undefined],
      ])('refuses a chat message sequence that is %s (#1551)', (_what, chatMessageSequence) => {
        expect(() => describeNotification(type, chatPayload({ chatMessageSequence }))).toThrow(TypeError);
      });

      it.each(['eventId', 'chatMessageId'])('still refuses a numeric %s (#1551)', (field) => {
        expect(() => describeNotification(type, chatPayload({ [field]: 7 }))).toThrow(TypeError);
      });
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
