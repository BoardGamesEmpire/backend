import { EventChatAccess } from '@bge/database';
import { t } from '@bge/i18n';
import { assertChatPostWithinRead, assertCreatedChatPolicy } from './chat-policy';

const { AllAttendees, Responded, MaybeOrAttending, Attending } = EventChatAccess;

/** [read, post, accepted], every pair, as the specification. */
const PAIRS: readonly [EventChatAccess, EventChatAccess, boolean][] = [
  [AllAttendees, AllAttendees, true],
  [AllAttendees, Responded, true],
  [AllAttendees, MaybeOrAttending, true],
  [AllAttendees, Attending, true],
  [Responded, AllAttendees, false],
  [Responded, Responded, true],
  [Responded, MaybeOrAttending, true],
  [Responded, Attending, true],
  [MaybeOrAttending, AllAttendees, false],
  [MaybeOrAttending, Responded, false],
  [MaybeOrAttending, MaybeOrAttending, true],
  [MaybeOrAttending, Attending, true],
  [Attending, AllAttendees, false],
  [Attending, Responded, false],
  [Attending, MaybeOrAttending, false],
  [Attending, Attending, true],
];

const REFUSAL = {
  status: 400,
  response: { code: 'EVENT_POLICY_CHAT_POST_WIDER', message: t('errors.event_policy.chat_post_wider') },
};

/** The error `run` throws, or null when it throws none. */
function refusalOf(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }

  return null;
}

describe('assertChatPostWithinRead', () => {
  // Each pair is written out, so a level whose RSVPs change has to change
  // here too.
  it.each(PAIRS)('read %s, post %s: accepted %s (#1544)', (chatReadAccess, chatPostAccess, accepted) => {
    const refusal = refusalOf(() => assertChatPostWithinRead({ chatReadAccess, chatPostAccess }));

    if (accepted) {
      expect(refusal).toBeNull();
    } else {
      expect(refusal).toMatchObject(REFUSAL);
    }
  });
});

describe('assertCreatedChatPolicy', () => {
  it('accepts a create that sends no policy, or no chat access level (#1544)', () => {
    expect(() => assertCreatedChatPolicy(undefined)).not.toThrow();
    expect(() => assertCreatedChatPolicy({})).not.toThrow();
  });

  // Post access left out is AllAttendees, the column's default, so narrowing
  // reading means sending both.
  it('refuses read access narrowed alone, and accepts it with post access narrowed as far (#1544)', () => {
    expect(refusalOf(() => assertCreatedChatPolicy({ chatReadAccess: Attending }))).toMatchObject(REFUSAL);
    expect(() => assertCreatedChatPolicy({ chatReadAccess: Attending, chatPostAccess: Attending })).not.toThrow();
  });

  it('accepts post access narrowed alone (#1544)', () => {
    expect(() => assertCreatedChatPolicy({ chatPostAccess: Attending })).not.toThrow();
  });
});
