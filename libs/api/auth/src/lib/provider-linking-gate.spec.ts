import type { PrismaClient } from '@bge/database';
import { ProviderLinkingPolicy } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import type { ProviderLinkingGateDeps } from './provider-linking-gate';
import { createProviderLinkingGate, providerLinkingPolicyReader } from './provider-linking-gate';

const render = (key: I18nPath): string => `rendered:${key}`;

const NEEDS_SIGN_IN = {
  error: 'account_not_linked',
  errorDescription: render('errors.auth.provider_link_needs_sign_in'),
};

const EMAIL_UNVERIFIED = {
  error: 'account_not_linked',
  errorDescription: render('errors.auth.provider_link_email_unverified'),
};

/** A provider sign-in's OAuth state on the callback: no `link`, since no signed-in user started it. */
const SIGN_IN_STATE = { callbackURL: '/', codeVerifier: 'verifier' };

/** The state of a link a signed-in user started from `/link-social`. */
const LINK_STATE = { callbackURL: '/', codeVerifier: 'verifier', link: { userId: 'u', email: 'e' } };

/** A gate over the given policy and OAuth state, with the mocks it reads them through. */
const gateOver = (
  policy: ProviderLinkingPolicy | null,
  state: Readonly<Record<string, unknown>> | null = SIGN_IN_STATE,
  overrides: Partial<ProviderLinkingGateDeps> = {},
) => {
  const deps = {
    readPolicy: jest.fn(async () => policy),
    readOAuthState: jest.fn(async () => state),
    render,
    ...overrides,
  };

  return { gate: createProviderLinkingGate(deps), deps };
};

/** What better-auth hands the gate for a link: the provider's claims, mapped, the action and the provider. */
const linking = (user: { readonly emailVerified?: unknown }, providerId = 'fake') => ({
  user,
  source: { action: 'link-account', oauth: { providerId } },
});

describe('createProviderLinkingGate', () => {
  it('leaves every action but link-account alone (#913)', async () => {
    const { gate, deps } = gateOver(ProviderLinkingPolicy.SignedIn);

    for (const action of ['create-user', 'sign-in']) {
      await expect(gate({ user: { emailVerified: false }, source: { action } })).resolves.toBeUndefined();
    }

    expect(deps.readPolicy).not.toHaveBeenCalled();
  });

  // `link` rides the OAuth state only when a signed-in user started the flow
  // from `/link-social`; better-auth writes it after the client's
  // `additionalData`, so a client can't set it.
  it('lets an explicit link through, whatever the policy (#913)', async () => {
    for (const policy of [ProviderLinkingPolicy.SignedIn, ProviderLinkingPolicy.AutomaticWhenVerified, null]) {
      const { gate } = gateOver(policy, LINK_STATE);

      await expect(gate(linking({ emailVerified: false }))).resolves.toBeUndefined();
    }
  });

  it('refuses a link a sign-in makes itself under SignedIn, with account_not_linked and the sign-in message (#913)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.SignedIn);

    await expect(gate(linking({ emailVerified: true }))).resolves.toEqual(NEEDS_SIGN_IN);
  });

  it('refuses a link a sign-in makes itself when the row is missing (#913)', async () => {
    const { gate } = gateOver(null);

    await expect(gate(linking({ emailVerified: true }))).resolves.toEqual(NEEDS_SIGN_IN);
  });

  // A link made on a route with no redirect flow, such as `/sign-in/social`
  // with an ID token, has no OAuth state at all. The gate reads the action and
  // the state, never the path, so that link meets the policy too.
  it('refuses a link a sign-in makes itself with no OAuth state (#913)', async () => {
    const signedIn = gateOver(ProviderLinkingPolicy.SignedIn, null);
    await expect(signedIn.gate(linking({ emailVerified: true }))).resolves.toEqual(NEEDS_SIGN_IN);

    const automatic = gateOver(ProviderLinkingPolicy.AutomaticWhenVerified, null);
    await expect(automatic.gate(linking({ emailVerified: true }))).resolves.toBeUndefined();
  });

  it('links automatically when the provider confirms the email (#913)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.AutomaticWhenVerified);

    await expect(gate(linking({ emailVerified: true }))).resolves.toBeUndefined();
  });

  // better-auth lets a provider it trusts for linking, one the operator allows
  // unverified emails for, past its own check on the provider's email. So the
  // gate's check is the only one such a provider meets.
  it('refuses an automatic link the provider does not confirm, whatever the trusted list says (#913)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.AutomaticWhenVerified);

    for (const user of [{ emailVerified: false }, {}, { emailVerified: 'true' }]) {
      await expect(gate(linking(user))).resolves.toEqual(EMAIL_UNVERIFIED);
    }
  });

  // better-auth refuses the sign-in when the gate throws, so a read that fails
  // must reach it rather than be taken for a policy.
  it('refuses when the policy cannot be read (#913)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.AutomaticWhenVerified, SIGN_IN_STATE, {
      readPolicy: jest.fn(async () => {
        throw new Error('connection lost');
      }),
    });

    await expect(gate(linking({ emailVerified: true }))).rejects.toThrow('connection lost');
  });
});

describe('createProviderLinkingGate: a link ticket’s session (#1049)', () => {
  const SESSION_ENDED = {
    error: 'unable_to_link_account',
    errorDescription: render('errors.auth.provider_link_session_ended'),
  };

  /** A refusal that is this server's fault: the app hears an outage it can retry, not that it was signed out. */
  const UNAVAILABLE = {
    error: 'APP_SIGN_IN_UNAVAILABLE',
    errorDescription: render('errors.auth.app_sign_in_link_unavailable'),
  };

  /** A link started from a link ticket: `link`, and the minting session's id in the server context. */
  const TICKET_LINK_STATE = {
    ...LINK_STATE,
    serverContext: { appSignInFlow: 'flow-1', appLinkSession: 's1', appLinkProvider: 'fake' },
  };

  const LINK_TICKET_INVALID = {
    error: 'APP_SIGN_IN_LINK_TICKET_INVALID',
    errorDescription: render('errors.auth.app_sign_in_link_ticket_invalid'),
  };

  /** better-auth's context as the gate reads it, with the user's live sessions. */
  const contextWith = (ids: readonly string[]) => {
    const listSessions = jest.fn<Promise<{ id: string }[]>, [string, { onlyActiveSessions: boolean }]>(async () =>
      ids.map((id) => ({ id })),
    );

    const logger = { error: jest.fn() };

    return { listSessions, logger, ctx: { context: { internalAdapter: { listSessions }, logger } } };
  };

  // The app signed out while the person was at the provider: the link the
  // ticket stood for goes with the session (#1049).
  it('refuses a link whose minting session has ended, with unable_to_link_account and a message (#1049)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.SignedIn, TICKET_LINK_STATE);
    const { listSessions, ctx } = contextWith(['s2']);

    await expect(gate(linking({ emailVerified: true }), ctx)).resolves.toEqual(SESSION_ENDED);
    expect(listSessions).toHaveBeenCalledWith('u', { onlyActiveSessions: true });
  });

  // Without the session id, a link inside an app sign-in's flow would have no
  // binding at all, so it fails closed, as this server's fault (#1049).
  it('refuses a link in an app sign-in’s flow that carries no session id with APP_SIGN_IN_UNAVAILABLE (#1049)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.SignedIn, {
      ...LINK_STATE,
      serverContext: { appSignInFlow: 'flow-1' },
    });
    const { listSessions, ctx } = contextWith(['s1']);

    await expect(gate(linking({ emailVerified: true }), ctx)).resolves.toEqual(UNAVAILABLE);
    expect(listSessions).not.toHaveBeenCalled();
  });

  // better-auth's callback takes the provider from its path, and the state
  // names none, so the browser holding the state could finish the link at
  // another provider than the link ticket's (#1049).
  it('refuses a link through another provider than the link ticket’s with APP_SIGN_IN_LINK_TICKET_INVALID (#1049)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.SignedIn, TICKET_LINK_STATE);
    const { listSessions, ctx } = contextWith(['s1']);

    await expect(gate(linking({ emailVerified: true }, 'other'), ctx)).resolves.toEqual(LINK_TICKET_INVALID);
    expect(listSessions).not.toHaveBeenCalled();
  });

  it('refuses a link whose state lacks the link ticket’s provider with APP_SIGN_IN_UNAVAILABLE (#1049)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.SignedIn, {
      ...LINK_STATE,
      serverContext: { appSignInFlow: 'flow-1', appLinkSession: 's1' },
    });

    await expect(gate(linking({ emailVerified: true }), contextWith(['s1']).ctx)).resolves.toEqual(UNAVAILABLE);
  });

  it('lets a link through while its minting session is live (#1049)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.SignedIn, TICKET_LINK_STATE);

    await expect(gate(linking({ emailVerified: false }), contextWith(['s0', 's1']).ctx)).resolves.toBeUndefined();
  });

  it('refuses a link with a session id when better-auth passes no context, with APP_SIGN_IN_UNAVAILABLE (#1049)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.SignedIn, TICKET_LINK_STATE);

    await expect(gate(linking({ emailVerified: true }))).resolves.toEqual(UNAVAILABLE);
  });

  // Thrown, the failure would reach the app as better-auth's
  // `validation_failed`, which reads as permanent (#1049).
  it('refuses with APP_SIGN_IN_UNAVAILABLE, and logs, when the sessions can’t be read (#1049)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.SignedIn, TICKET_LINK_STATE);
    const { listSessions, logger, ctx } = contextWith([]);
    const failure = new Error('connection lost');
    listSessions.mockRejectedValue(failure);

    await expect(gate(linking({ emailVerified: true }), ctx)).resolves.toEqual(UNAVAILABLE);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), failure);
  });

  // `/link-social` carries better-auth's own encrypted session token, which
  // its link branch checks; the gate leaves that link to it.
  it('leaves a /link-social link, with no session id, to better-auth’s own check (#1049)', async () => {
    const { gate } = gateOver(ProviderLinkingPolicy.SignedIn, LINK_STATE);
    const { listSessions, ctx } = contextWith([]);

    await expect(gate(linking({ emailVerified: true }), ctx)).resolves.toBeUndefined();
    expect(listSessions).not.toHaveBeenCalled();
  });
});

describe('providerLinkingPolicyReader', () => {
  const prismaReading = (row: { providerLinkingPolicy: ProviderLinkingPolicy } | null) => ({
    systemSetting: { findUnique: jest.fn().mockResolvedValue(row) },
  });

  it('reads the policy off the singleton row (#913)', async () => {
    const prisma = prismaReading({ providerLinkingPolicy: ProviderLinkingPolicy.AutomaticWhenVerified });

    await expect(providerLinkingPolicyReader(prisma as unknown as PrismaClient)()).resolves.toBe(
      ProviderLinkingPolicy.AutomaticWhenVerified,
    );
    expect(prisma.systemSetting.findUnique).toHaveBeenCalledWith({
      where: { singleton: true },
      select: { providerLinkingPolicy: true },
    });
  });

  it('reads no policy when the row is missing (#913)', async () => {
    await expect(providerLinkingPolicyReader(prismaReading(null) as unknown as PrismaClient)()).resolves.toBeNull();
  });
});
