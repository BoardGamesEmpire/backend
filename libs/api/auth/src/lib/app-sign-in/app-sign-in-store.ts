import { generateRandomString } from 'better-auth/crypto';
import { createHash } from 'node:crypto';
import * as z from 'zod';
import type { JsonObject } from './json-object';
import { parseJsonObject } from './json-object';
import { parseAppReturnAddress } from './return-address';

/** How long an app sign-in's flow, and the code issued for it, last: ten minutes (#1019). */
export const APP_SIGN_IN_LIFETIME_MS = 10 * 60 * 1000;

/**
 * How long a link ticket lasts: two minutes (#1049). No one acts between the
 * app minting it and the browser opening it, so this bounds only how long a
 * leaked one is worth anything.
 */
export const LINK_TICKET_LIFETIME_MS = 2 * 60 * 1000;

/** Random characters in a flow id and in a code: 192 bits from better-auth's 64-character alphabet. */
const RANDOM_LENGTH = 32;

const FLOW_PREFIX = 'app-sign-in-flow:';
const CODE_PREFIX = 'app-sign-in-code:';
const LINK_TICKET_PREFIX = 'app-link-ticket:';
const PENDING_LINK_PREFIX = 'app-link-pending:';
const LINK_CODE_PREFIX = 'app-link-code:';

/** A native app's sign-in request, kept while the person signs in at the provider (#1019). */
export interface AppSignInFlow {
  /** The app's PKCE challenge, which the code is bound to. */
  readonly codeChallenge: string;

  /** `'link'` for a flow started from a link ticket (#1049); absent for a sign-in. */
  readonly kind?: 'link';

  /** The return address the app asked for, parsed: one the server sends sign-ins to. */
  readonly returnAddress: URL;

  /** The app's `state`, sent back to it unchanged. Absent when the app sent none. */
  readonly state?: string;
}

/** The record a code stands for: the user who signed in, and the challenge the app's verifier must match. */
export interface AppSignInCodeRecord {
  readonly codeChallenge: string;
  readonly userId: string;
}

/**
 * What a link ticket stands for (#1049): the signed-in user it links a
 * provider to, the session that minted it, which must still be live when the
 * link is written, and the provider and PKCE challenge the start request must
 * name.
 */
const linkTicketRecordSchema = z
  .object({ codeChallenge: z.string(), providerId: z.string(), sessionId: z.string(), userId: z.string() })
  .readonly();

export type LinkTicketRecord = z.infer<typeof linkTicketRecordSchema>;

/** A field better-auth may leave empty: any value that isn't a string reads as absent. */
const optionalString = z.string().optional().catch(undefined);

/**
 * The account better-auth checked and was about to write for a link ticket's
 * link (#1049): the provider identity and the scopes granted. Parsed both
 * from the account create hook's input and from storage, so what is kept is
 * only these fields.
 *
 * Never the provider's tokens. Nothing on this server reads them after the
 * callback, and a pending link waits in the shared auth store, where a
 * credential held for an abandoned link would outlive any need for it. An
 * older pending link would also, on confirmation, write its tokens over a
 * newer flow's. The linked row gets the tokens at the next sign-in through
 * the provider, as better-auth stores them on every sign-in.
 */
export const pendingAccountSchema = z
  .object({ accountId: z.string(), providerId: z.string(), scope: optionalString })
  .readonly();

export type PendingAccount = z.infer<typeof pendingAccountSchema>;

/**
 * A link the callback checked and held back for the app to confirm (#1049).
 * `sessionId` is the session that minted the link ticket, which must confirm
 * the link.
 */
const pendingLinkRecordSchema = z
  .object({ account: pendingAccountSchema, sessionId: z.string(), userId: z.string() })
  .readonly();

export type PendingLinkRecord = z.infer<typeof pendingLinkRecordSchema>;

/** What a link code stands for: the pending link, and the challenge the app's verifier must match (#1049). */
const linkCodeRecordSchema = z
  .object({
    account: pendingAccountSchema,
    codeChallenge: z.string(),
    sessionId: z.string(),
    userId: z.string(),
  })
  .readonly();

export type LinkCodeRecord = z.infer<typeof linkCodeRecordSchema>;

/**
 * The slice of better-auth's internal adapter the records go through: its
 * verification store, which is Redis here. A record is taken out with
 * `consumeVerificationValue`, once, and one past its expiry reads as gone.
 */
export interface VerificationStore {
  consumeVerificationValue(identifier: string): Promise<{ readonly value: string } | null>;
  createVerificationValue(data: { expiresAt: Date; identifier: string; value: string }): Promise<unknown>;
}

export interface AppSignInStore {
  /** Records a single-use code standing for `record`, and returns the code. Only its hash is stored. */
  issueCode(record: AppSignInCodeRecord): Promise<string>;

  /** Records a single-use link code standing for `record`, and returns the code. Only its hash is stored. */
  issueLinkCode(record: LinkCodeRecord): Promise<string>;

  /** Records a single-use link ticket standing for `record`, and returns it. Only its hash is stored. */
  issueLinkTicket(record: LinkTicketRecord): Promise<string>;

  /** Records the app's request, and returns the flow's id. */
  openFlow(flow: AppSignInFlow): Promise<string>;

  /** The record a code stands for, once: a second redeem, an unknown code or one that expired finds nothing. */
  redeemCode(code: string): Promise<AppSignInCodeRecord | null>;

  /** The record a link code stands for, once: a second redeem, an unknown code or one that expired finds nothing. */
  redeemLinkCode(code: string): Promise<LinkCodeRecord | null>;

  /** The record a link ticket stands for, once: a second redeem, an unknown ticket or one that expired finds nothing. */
  redeemLinkTicket(linkTicket: string): Promise<LinkTicketRecord | null>;

  /** Holds a checked link back, by its flow, until the callback's hand-off. */
  savePendingLink(flowId: string, record: PendingLinkRecord): Promise<void>;

  /**
   * The flow, once: a second take, or one after it expired, finds nothing.
   * So does a flow whose address is no longer one the server sends sign-ins to.
   */
  takeFlow(flowId: string): Promise<AppSignInFlow | null>;

  /** The link held back for the flow, once. */
  takePendingLink(flowId: string): Promise<PendingLinkRecord | null>;
}

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

/**
 * Only a pending account's own fields, so nothing else a caller's object
 * carries, a provider token above all, reaches the store (#1049).
 */
const storedAccount = ({ accountId, providerId, scope }: PendingAccount): PendingAccount => ({
  accountId,
  providerId,
  scope,
});

function toFlow(record: JsonObject | null): AppSignInFlow | null {
  const returnAddress =
    typeof record?.['returnAddress'] === 'string' ? parseAppReturnAddress(record['returnAddress']) : null;

  if (
    record === null ||
    returnAddress === null ||
    typeof record['codeChallenge'] !== 'string' ||
    (record['state'] !== undefined && typeof record['state'] !== 'string') ||
    (record['kind'] !== undefined && record['kind'] !== 'link')
  ) {
    return null;
  }

  return {
    returnAddress,
    codeChallenge: record['codeChallenge'],
    ...(typeof record['state'] === 'string' ? { state: record['state'] } : {}),
    ...(record['kind'] === 'link' ? { kind: 'link' as const } : {}),
  };
}

function toCodeRecord(record: JsonObject | null): AppSignInCodeRecord | null {
  if (record === null || typeof record['userId'] !== 'string' || typeof record['codeChallenge'] !== 'string') {
    return null;
  }

  return { userId: record['userId'], codeChallenge: record['codeChallenge'] };
}

/** `record` as `schema` reads it, or `null` when it doesn't fit. */
function parsed<T>(schema: z.ZodType<T>, record: JsonObject | null): T | null {
  const result = schema.safeParse(record);

  return result.success ? result.data : null;
}

/**
 * The records an app sign-in keeps in better-auth's verification store
 * (#1019): the flow, from the app's request until the callback, and the code,
 * from the callback until the app exchanges it. Each is single use and lives
 * {@link APP_SIGN_IN_LIFETIME_MS}. No session is kept between requests: the
 * callback hands its session over in the same request.
 *
 * A link ticket (#1049) is kept from the app's request for one until the
 * start route reads it. It is single use too, and lives
 * {@link LINK_TICKET_LIFETIME_MS}. A link the callback held back is kept by
 * its flow until the hand-off, and its link code until the app confirms it;
 * both live {@link APP_SIGN_IN_LIFETIME_MS}.
 */
export function createAppSignInStore(store: VerificationStore, now: () => number = Date.now): AppSignInStore {
  const save = async (identifier: string, value: object, lifetimeMs = APP_SIGN_IN_LIFETIME_MS): Promise<void> => {
    const saved = await store.createVerificationValue({
      identifier,
      value: JSON.stringify(value),
      expiresAt: new Date(now() + lifetimeMs),
    });

    if (!saved) {
      throw new Error('The app sign-in record could not be stored');
    }
  };

  const take = async (identifier: string): Promise<JsonObject | null> => {
    const record = await store.consumeVerificationValue(identifier);
    return record === null ? null : parseJsonObject(record.value);
  };

  return {
    async openFlow(flow) {
      const flowId = generateRandomString(RANDOM_LENGTH);
      await save(`${FLOW_PREFIX}${flowId}`, { ...flow, returnAddress: flow.returnAddress.href });
      return flowId;
    },

    async takeFlow(flowId) {
      return toFlow(await take(`${FLOW_PREFIX}${flowId}`));
    },

    async issueCode(record) {
      const code = generateRandomString(RANDOM_LENGTH);
      await save(`${CODE_PREFIX}${sha256Hex(code)}`, { userId: record.userId, codeChallenge: record.codeChallenge });
      return code;
    },

    async redeemCode(code) {
      return toCodeRecord(await take(`${CODE_PREFIX}${sha256Hex(code)}`));
    },

    async issueLinkTicket(record) {
      const linkTicket = generateRandomString(RANDOM_LENGTH);
      await save(
        `${LINK_TICKET_PREFIX}${sha256Hex(linkTicket)}`,
        {
          userId: record.userId,
          sessionId: record.sessionId,
          providerId: record.providerId,
          codeChallenge: record.codeChallenge,
        },
        LINK_TICKET_LIFETIME_MS,
      );
      return linkTicket;
    },

    async savePendingLink(flowId, record) {
      await save(`${PENDING_LINK_PREFIX}${flowId}`, {
        userId: record.userId,
        sessionId: record.sessionId,
        account: storedAccount(record.account),
      });
    },

    async takePendingLink(flowId) {
      return parsed(pendingLinkRecordSchema, await take(`${PENDING_LINK_PREFIX}${flowId}`));
    },

    async issueLinkCode(record) {
      const code = generateRandomString(RANDOM_LENGTH);
      await save(`${LINK_CODE_PREFIX}${sha256Hex(code)}`, {
        userId: record.userId,
        sessionId: record.sessionId,
        codeChallenge: record.codeChallenge,
        account: storedAccount(record.account),
      });
      return code;
    },

    async redeemLinkCode(code) {
      return parsed(linkCodeRecordSchema, await take(`${LINK_CODE_PREFIX}${sha256Hex(code)}`));
    },

    async redeemLinkTicket(linkTicket) {
      return parsed(linkTicketRecordSchema, await take(`${LINK_TICKET_PREFIX}${sha256Hex(linkTicket)}`));
    },
  };
}
