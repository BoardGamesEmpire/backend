import { createHash } from 'node:crypto';
import type { AppSignInFlow, LinkTicketRecord } from './app-sign-in-store';
import { APP_SIGN_IN_LIFETIME_MS, createAppSignInStore, LINK_TICKET_LIFETIME_MS } from './app-sign-in-store';
import { parseAppReturnAddress } from './return-address';
import { memoryVerificationStore } from './verification-store.fixture';

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

const returnAddress = (value: string): URL => {
  const address = parseAppReturnAddress(value);
  if (address === null) {
    throw new Error(`${value} is not a return address the server accepts`);
  }

  return address;
};

const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const FLOW: AppSignInFlow = {
  returnAddress: returnAddress('bge://oauth/server-7'),
  codeChallenge: CHALLENGE,
  state: 'a&b',
};
const CODE_RECORD = { userId: 'user-1', codeChallenge: CHALLENGE };
const LINK_TICKET_RECORD: LinkTicketRecord = {
  userId: 'user-1',
  sessionId: 'session-1',
  providerId: 'authentik',
  codeChallenge: CHALLENGE,
};

/** A flow as plain values, its address by `href`, for comparing. */
const plain = (flow: AppSignInFlow | null) => flow && { ...flow, returnAddress: flow.returnAddress.href };

describe('createAppSignInStore', () => {
  let clock: number;
  const now = () => clock;

  beforeEach(() => {
    clock = Date.parse('2026-11-03T12:00:00Z');
  });

  // The flow carries the app's request across the provider's sign-in, and the
  // callback takes it exactly once (#1019).
  it('gives back an open flow once, then nothing (#1019)', async () => {
    const { store } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);

    const flowId = await appSignIn.openFlow(FLOW);

    expect(plain(await appSignIn.takeFlow(flowId))).toEqual({
      returnAddress: 'bge://oauth/server-7',
      codeChallenge: CHALLENGE,
      state: 'a&b',
    });
    await expect(appSignIn.takeFlow(flowId)).resolves.toBeNull();
  });

  it('keeps a flow without a state as one without a state (#1019)', async () => {
    const { store } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);

    const flowId = await appSignIn.openFlow({ returnAddress: returnAddress('bge://oauth'), codeChallenge: CHALLENGE });

    expect(plain(await appSignIn.takeFlow(flowId))).toEqual({ returnAddress: 'bge://oauth', codeChallenge: CHALLENGE });
  });

  // Only the code's hash is stored, so a copy of the store can't redeem one
  // (#1019).
  it('issues a 32-character code, stores only its hash, and redeems it once (#1019)', async () => {
    const { store, records } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);

    const code = await appSignIn.issueCode(CODE_RECORD);

    expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect([...records.keys()]).toEqual([`app-sign-in-code:${sha256Hex(code)}`]);
    for (const [identifier, record] of records) {
      expect(identifier).not.toContain(code);
      expect(record.value).not.toContain(code);
    }

    await expect(appSignIn.redeemCode(code)).resolves.toEqual(CODE_RECORD);
    await expect(appSignIn.redeemCode(code)).resolves.toBeNull();
  });

  it('issues a different code each time (#1019)', async () => {
    const { store } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);

    const codes = await Promise.all([appSignIn.issueCode(CODE_RECORD), appSignIn.issueCode(CODE_RECORD)]);

    expect(new Set(codes).size).toBe(2);
  });

  it('redeems nothing for a code it never issued (#1019)', async () => {
    const { store } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);
    await appSignIn.issueCode(CODE_RECORD);

    await expect(appSignIn.redeemCode('a-code-this-store-never-issued--')).resolves.toBeNull();
  });

  // Each record lives ten minutes; an end-to-end test can't wait that long.
  it('stores every record to expire ten minutes from now (#1019)', async () => {
    const { store, records } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);

    await appSignIn.openFlow(FLOW);
    await appSignIn.issueCode(CODE_RECORD);

    expect(records.size).toBe(2);
    for (const record of records.values()) {
      expect(record.expiresAt.getTime()).toBe(clock + 600_000);
    }

    expect(APP_SIGN_IN_LIFETIME_MS).toBe(600_000);
  });

  it('gives back neither a flow nor a code once ten minutes have passed (#1019)', async () => {
    const { store } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);
    const flowId = await appSignIn.openFlow(FLOW);
    const code = await appSignIn.issueCode(CODE_RECORD);

    clock += APP_SIGN_IN_LIFETIME_MS + 1;

    await expect(appSignIn.takeFlow(flowId)).resolves.toBeNull();
    await expect(appSignIn.redeemCode(code)).resolves.toBeNull();
  });

  // A record that doesn't read as one of ours is no flow and no code, rather
  // than an error a request would answer 500 to.
  it.each([
    ['not JSON', 'not json'],
    ['JSON of the wrong shape', JSON.stringify({ returnAddress: 7 })],
    ['JSON null', 'null'],
  ])('reads a record that is %s as nothing (#1019)', async (_case, value) => {
    const { store, records } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);
    const flowId = await appSignIn.openFlow(FLOW);
    const code = await appSignIn.issueCode(CODE_RECORD);
    for (const [identifier, record] of records) {
      records.set(identifier, { ...record, value });
    }

    await expect(appSignIn.takeFlow(flowId)).resolves.toBeNull();
    await expect(appSignIn.redeemCode(code)).resolves.toBeNull();
  });

  // The address is checked again on the way out, so a flow never sends a code
  // anywhere the server wouldn't accept as a return address (#1019).
  it('reads a flow whose address is no longer a return address as nothing (#1019)', async () => {
    const { store, records } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);
    const flowId = await appSignIn.openFlow(FLOW);
    for (const [identifier, record] of records) {
      records.set(identifier, {
        ...record,
        value: JSON.stringify({ returnAddress: 'https://attacker.example/cb', codeChallenge: CHALLENGE }),
      });
    }

    await expect(appSignIn.takeFlow(flowId)).resolves.toBeNull();
  });

  // A link ticket stands for a signed-in user's authority to link a provider,
  // so only its hash is stored, as a code's is (#1049).
  it('issues a 32-character link ticket, stores only its hash, and redeems it once (#1049)', async () => {
    const { store, records } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);

    const linkTicket = await appSignIn.issueLinkTicket(LINK_TICKET_RECORD);

    expect(linkTicket).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect([...records.keys()]).toEqual([`app-link-ticket:${sha256Hex(linkTicket)}`]);
    for (const [identifier, record] of records) {
      expect(identifier).not.toContain(linkTicket);
      expect(record.value).not.toContain(linkTicket);
    }

    await expect(appSignIn.redeemLinkTicket(linkTicket)).resolves.toEqual(LINK_TICKET_RECORD);
    await expect(appSignIn.redeemLinkTicket(linkTicket)).resolves.toBeNull();
  });

  // No one acts between minting a link ticket and opening it, so it lives two
  // minutes: a leaked one is useful for no longer than that (#1049).
  it('stores a link ticket to expire two minutes from now, and redeems nothing after (#1049)', async () => {
    const { store, records } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);

    const linkTicket = await appSignIn.issueLinkTicket(LINK_TICKET_RECORD);

    expect(LINK_TICKET_LIFETIME_MS).toBe(120_000);
    expect([...records.values()].map((record) => record.expiresAt.getTime())).toEqual([clock + 120_000]);

    clock += LINK_TICKET_LIFETIME_MS + 1;

    await expect(appSignIn.redeemLinkTicket(linkTicket)).resolves.toBeNull();
  });

  it('reads a link ticket record missing any of its fields as nothing (#1049)', async () => {
    for (const missing of ['userId', 'sessionId', 'providerId', 'codeChallenge'] as const) {
      const { store, records } = memoryVerificationStore(now);
      const appSignIn = createAppSignInStore(store, now);
      const linkTicket = await appSignIn.issueLinkTicket(LINK_TICKET_RECORD);
      const rest = Object.fromEntries(Object.entries(LINK_TICKET_RECORD).filter(([field]) => field !== missing));
      for (const [identifier, record] of records) {
        records.set(identifier, { ...record, value: JSON.stringify(rest) });
      }

      await expect(appSignIn.redeemLinkTicket(linkTicket)).resolves.toBeNull();
    }
  });

  // A link flow never mints a code, and a sign-in flow never reads as a
  // finished link, so the flow keeps which one it is (#1049).
  it('keeps a link flow’s kind, and reads a flow of an unknown kind as nothing (#1049)', async () => {
    const { store, records } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);

    const linkFlowId = await appSignIn.openFlow({ ...FLOW, kind: 'link' });
    expect(plain(await appSignIn.takeFlow(linkFlowId))).toEqual({
      returnAddress: 'bge://oauth/server-7',
      codeChallenge: CHALLENGE,
      state: 'a&b',
      kind: 'link',
    });

    const signInFlowId = await appSignIn.openFlow(FLOW);
    expect(await appSignIn.takeFlow(signInFlowId)).not.toHaveProperty('kind');

    const otherFlowId = await appSignIn.openFlow(FLOW);
    for (const [identifier, record] of records) {
      records.set(identifier, {
        ...record,
        value: JSON.stringify({ returnAddress: 'bge://oauth', codeChallenge: CHALLENGE, kind: 'other' }),
      });
    }

    await expect(appSignIn.takeFlow(otherFlowId)).resolves.toBeNull();
  });

  /** The account better-auth checked and was about to write, as the hook keeps it (#1049). */
  const PENDING_ACCOUNT = { providerId: 'authentik', accountId: 'sub-1', scope: 'openid,email' };

  // A pending link waits in the shared auth store, so it never holds the
  // provider's tokens, whatever the caller's object carries (#1049).
  it('stores a pending link and a link code without the provider’s tokens (#1049)', async () => {
    const { store, records } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);
    const withTokens = { ...PENDING_ACCOUNT, accessToken: 'access', refreshToken: 'refresh', idToken: 'id-token' };

    await appSignIn.savePendingLink('flow-1', { userId: 'user-1', sessionId: 'session-1', account: withTokens });
    await appSignIn.issueLinkCode({
      userId: 'user-1',
      sessionId: 'session-1',
      codeChallenge: 'challenge',
      account: withTokens,
    });

    const stored = [...records.values()].map((record) => record.value);
    expect(stored).toHaveLength(2);
    for (const value of stored) {
      expect(value).not.toMatch(/access|refresh|id-token/);
    }
  });

  // The pending link waits from the callback's hook until its hand-off, in
  // the same request, keyed by the flow, once (#1049).
  it('keeps a pending link by its flow, and gives it back once (#1049)', async () => {
    const { store, records } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);
    const pending = { userId: 'user-1', sessionId: 'session-1', account: PENDING_ACCOUNT };

    await appSignIn.savePendingLink('flow-1', pending);

    expect([...records.keys()]).toEqual(['app-link-pending:flow-1']);
    await expect(appSignIn.takePendingLink('flow-1')).resolves.toEqual(pending);
    await expect(appSignIn.takePendingLink('flow-1')).resolves.toBeNull();
  });

  // The app confirms with this code; only its hash is stored, as a sign-in
  // code's is, and it lives as long (#1049).
  it('issues a link code, stores only its hash, redeems it once and not after ten minutes (#1049)', async () => {
    const { store, records } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);
    const record = { userId: 'user-1', sessionId: 'session-1', codeChallenge: CHALLENGE, account: PENDING_ACCOUNT };

    const code = await appSignIn.issueLinkCode(record);

    expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect([...records.keys()]).toEqual([`app-link-code:${sha256Hex(code)}`]);
    expect([...records.values()][0].expiresAt.getTime()).toBe(clock + APP_SIGN_IN_LIFETIME_MS);
    await expect(appSignIn.redeemLinkCode(code)).resolves.toEqual(record);
    await expect(appSignIn.redeemLinkCode(code)).resolves.toBeNull();

    const late = await appSignIn.issueLinkCode(record);
    clock += APP_SIGN_IN_LIFETIME_MS + 1;
    await expect(appSignIn.redeemLinkCode(late)).resolves.toBeNull();
  });

  it('reads a pending link or link code without its account’s provider or id as nothing (#1049)', async () => {
    const { store, records } = memoryVerificationStore(now);
    const appSignIn = createAppSignInStore(store, now);
    await appSignIn.savePendingLink('flow-1', { userId: 'u', sessionId: 's', account: PENDING_ACCOUNT });
    const code = await appSignIn.issueLinkCode({
      userId: 'u',
      sessionId: 's',
      codeChallenge: CHALLENGE,
      account: PENDING_ACCOUNT,
    });
    for (const [identifier, record] of records) {
      const value = JSON.parse(record.value) as { account: Record<string, unknown> };
      records.set(identifier, { ...record, value: JSON.stringify({ ...value, account: { accountId: 'sub-1' } }) });
    }

    await expect(appSignIn.takePendingLink('flow-1')).resolves.toBeNull();
    await expect(appSignIn.redeemLinkCode(code)).resolves.toBeNull();
  });
});
