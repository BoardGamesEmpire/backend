import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';
import { DEFAULT_CHAT_POLICY } from './chat-access';
import { CHAT_ACCESS_STATUSES } from './chat-access-levels';
import type { ChatPolicy } from './chat-facts';

/** The two levels an event policy sets for its event chat, which are judged together (#1544). */
type ChatLevels = Pick<ChatPolicy, 'chatPostAccess' | 'chatReadAccess'>;

/**
 * Refuses post access wider than read access: an RSVP that would let an
 * attendee post in an event chat they can't read (#1544). It reads the RSVPs
 * each level admits from the table that decides access, so the two can't
 * disagree.
 *
 * Judge the policy a write leaves, the stored policy merged with the patch,
 * not the patch alone. Neither level is changed on the host's behalf.
 */
export function assertChatPostWithinRead(policy: ChatLevels): void {
  const readers = CHAT_ACCESS_STATUSES[policy.chatReadAccess];
  const postIsWider = CHAT_ACCESS_STATUSES[policy.chatPostAccess].some((status) => !readers.includes(status));

  if (postIsWider) {
    throw new CodedHttpException(
      Http.BadRequest,
      'EVENT_POLICY_CHAT_POST_WIDER',
      t('errors.event_policy.chat_post_wider'),
    );
  }
}

/**
 * Refuses the chat access levels an event is created with on the same terms as
 * a policy edit (#1544): the levels sent, over the schema's defaults for the
 * ones left out.
 */
export function assertCreatedChatPolicy(policy: Partial<ChatLevels> | undefined): void {
  assertChatPostWithinRead({
    chatReadAccess: policy?.chatReadAccess ?? DEFAULT_CHAT_POLICY.chatReadAccess,
    chatPostAccess: policy?.chatPostAccess ?? DEFAULT_CHAT_POLICY.chatPostAccess,
  });
}
