import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { StartedAppSignIn } from '../support/app-sign-in';
import {
  APP_SIGN_IN_RETURN_PATH,
  appSignInThroughProvider,
  exchangeAppSignInCode,
  mintLinkTicket,
  nextLocation,
  pkcePair,
  startAppSignIn,
} from '../support/app-sign-in';
import { postToAuth } from '../support/auth-routes';
import { FAKE_PROVIDER_ID, LENIENT_FAKE_PROVIDER_ID, requireBaseUrl } from '../support/e2e-env';
import { ageStoredSession } from '../support/session-age';
import { cookiePairs, fakeProviderUrl, registerTicket, sessionCookieOf } from '../support/sign-in-provider';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

const DISCOVERY_PATH = '/.well-known/bge-identity';
const GET_SESSION_PATH = '/api/auth/get-session';
const SIGN_IN_PATH = '/api/auth/sign-in/email';
const SIGN_OUT_PATH = '/api/auth/sign-out';
const A_DAY_AND_AN_HOUR_MS = 25 * 60 * 60 * 1000;

/** What the app is told, by code: the message catalog's sentences, as the client sees them. */
const MESSAGES = {
  APP_SIGN_IN_LINK_TICKET_INVALID:
    'This request to link a sign-in provider has expired or was already used. Start linking again from the app',
  PROVIDER_LINK_NEEDS_RECENT_SIGN_IN: 'Linking a sign-in provider needs a recent sign-in. Sign in again, then link it',
  oauth_provider_not_found:
    "That sign-in provider isn't available on this server, so the sign-in was stopped. Choose another way to sign in, or try again later",
  unable_to_link_account:
    "You were signed out of the app before the link finished, so the provider wasn't linked. Sign in again, then link it",
} as const;

/** A session credential's cookie: the token, the cached session data or its chunks, or "don't remember me". */
const CREDENTIAL_COOKIE = /\.(session_token|session_data|dont_remember)(\.\d+)?$/;

/** The app's query, as the app reads it. */
const queryOf = (url: URL): Record<string, string> => Object.fromEntries(url.searchParams);

/** Whether `url` is the official app's return address. */
const isAppAddress = (url: URL): boolean => url.protocol === 'bge:' && url.host === 'oauth' && url.pathname === '';

/** The session token a credential names: the part before its signature, which the store is keyed on. */
const sessionToken = (credential: string) => decodeURIComponent(credential).split('.')[0];

/**
 * Linking a sign-in provider from a native app (#1049), end to end: the app
 * mints a link ticket from its own bearer session, opens app sign-in's start
 * route with it in a browser that holds no session of the app's user, and the
 * person signs in at the fake provider. better-auth's callback writes the
 * link, and the browser goes back to `bge://oauth` with no code.
 */
describe('linking a sign-in provider from a native app (#1049)', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  /** A provider identity no other test uses, which vouches for its email so better-auth links it. */
  const freshClaims = () => {
    const unique = randomUUID().replaceAll('-', '').slice(0, 12);

    return {
      sub: randomUUID(),
      email: `e2e-link-${unique}@e2e.invalid`,
      email_verified: true,
      preferred_username: `e2e-link-${unique}`,
    };
  };

  /** The issuer discovery publishes, which every redirect to the app carries as `iss`. */
  const issuer = async (): Promise<string> => (await request(baseUrl).get(DISCOVERY_PATH).expect(200)).body.issuer;

  /** The user a credential signs in as, if it still does. */
  const sessionUserOf = async (headers: Record<string, string>): Promise<string | undefined> =>
    (await request(baseUrl).get(GET_SESSION_PATH).set(headers).expect(200)).body?.user?.id;

  /** How many Account rows link `sub` at the strict fake to `userId`. */
  const linkedRows = (userId: string, sub: string) =>
    db.client.account.count({ where: { userId, providerId: FAKE_PROVIDER_ID, accountId: sub } });

  /** A link ticket the app minted for `actor`, with the pair its challenge came from. */
  const mintedFor = async (actor: SessionActor, provider = FAKE_PROVIDER_ID) => {
    const pair = pkcePair();
    const response = await mintLinkTicket(baseUrl, actor.headers, { provider, code_challenge: pair.challenge });
    expect(response.status).toBe(200);
    const { ticket } = (await response.json()) as { ticket: string };

    return { linkTicket: ticket, pair };
  };

  /** Links `claims`' identity to `actor` through a link ticket, as the app and its browser would. */
  const linkThroughTicket = async (actor: SessionActor, claims: Record<string, unknown>, cookies?: string) => {
    const { linkTicket, pair } = await mintedFor(actor);

    return appSignInThroughProvider(baseUrl, claims, {
      linkTicket,
      pair,
      state: 'kept',
      ...(cookies === undefined ? {} : { cookies }),
    });
  };

  /**
   * The browser's steps after the start route: the provider, the API's
   * callback, and the return page when the callback sends the browser there.
   * Where the browser ends up.
   */
  const finishAtProvider = async (start: StartedAppSignIn, claims: Record<string, unknown>): Promise<URL> => {
    const authorize = new URL(start.location);
    authorize.searchParams.set('ticket', await registerTicket(fakeProviderUrl(), claims));
    const callbackUrl = await nextLocation(baseUrl, authorize);
    const cookies = cookiePairs(start.setCookie).join('; ');
    const next = await nextLocation(baseUrl, callbackUrl, cookies);

    return next.pathname === APP_SIGN_IN_RETURN_PATH ? nextLocation(baseUrl, next, cookies) : next;
  };

  it('links a provider for the app’s user, returns state and iss with no code, and leaves no session in the browser (#1049)', async () => {
    const actor = await actors.user();
    const claims = freshClaims();

    const result = await linkThroughTicket(actor, claims);

    expect(isAppAddress(result.appLocation)).toBe(true);
    expect(queryOf(result.appLocation)).toEqual({ state: 'kept', iss: await issuer() });
    expect(cookiePairs(result.callback.setCookie).filter((pair) => CREDENTIAL_COOKIE.test(pair.split('=')[0]))).toEqual(
      [],
    );
    expect(result.callback.headers.get('set-auth-token')).toBeNull();
    await expect(linkedRows(actor.user.id, claims.sub)).resolves.toBe(1);
    await expect(db.client.user.count({ where: { email: claims.email } })).resolves.toBe(0);

    // The linked provider now signs the same user in, from the app.
    const signIn = await appSignInThroughProvider(baseUrl, claims);
    const code = signIn.appLocation.searchParams.get('code') ?? '';
    const exchange = await exchangeAppSignInCode(baseUrl, { code, code_verifier: signIn.verifier });
    expect(exchange.status).toBe(200);
    await expect(exchange.json()).resolves.toMatchObject({ user: { id: actor.user.id } });
  });

  // The link ticket names the user; the browser's own session has no say in
  // it, and survives the link (#1049).
  it('links to the ticket’s user even when the browser is signed in as someone else, and keeps the browser’s session (#1049)', async () => {
    const actor = await actors.user();
    const someoneElse = await actors.user();
    const signedIn = await postToAuth(baseUrl, SIGN_IN_PATH)
      .send({ email: someoneElse.user.email, password: someoneElse.password })
      .expect(200);
    const browserCookie = sessionCookieOf(signedIn.headers['set-cookie']);
    const claims = freshClaims();

    const result = await linkThroughTicket(actor, claims, browserCookie);

    expect(queryOf(result.appLocation)).toEqual({ state: 'kept', iss: await issuer() });
    await expect(linkedRows(actor.user.id, claims.sub)).resolves.toBe(1);
    await expect(linkedRows(someoneElse.user.id, claims.sub)).resolves.toBe(0);
    await expect(sessionUserOf({ Cookie: browserCookie })).resolves.toBe(someoneElse.user.id);
  });

  it('refuses a used link ticket, and one for another provider or another challenge, with APP_SIGN_IN_LINK_TICKET_INVALID (#1049)', async () => {
    const actor = await actors.user();
    const refused = {
      error: 'APP_SIGN_IN_LINK_TICKET_INVALID',
      error_description: MESSAGES.APP_SIGN_IN_LINK_TICKET_INVALID,
      state: 'kept',
      iss: await issuer(),
    };

    const used = await mintedFor(actor);
    const first = await startAppSignIn(baseUrl, { ...used, state: 'kept' });
    expect(first.location.origin).toBe(new URL(fakeProviderUrl()).origin);
    const again = await startAppSignIn(baseUrl, { ...used, state: 'kept' });
    expect(queryOf(again.location)).toEqual(refused);

    const lenient = await mintedFor(actor, LENIENT_FAKE_PROVIDER_ID);
    const otherProvider = await startAppSignIn(baseUrl, { ...lenient, providerId: FAKE_PROVIDER_ID, state: 'kept' });
    expect(queryOf(otherProvider.location)).toEqual(refused);

    const { linkTicket } = await mintedFor(actor);
    const otherChallenge = await startAppSignIn(baseUrl, { linkTicket, pair: pkcePair(), state: 'kept' });
    expect(queryOf(otherChallenge.location)).toEqual(refused);
    expect(otherChallenge.setCookie).toEqual([]);
  });

  it('refuses to mint without a session (401), from a session a day old (403 PROVIDER_LINK_NEEDS_RECENT_SIGN_IN), and for an unknown provider (404) (#1049)', async () => {
    const { challenge } = pkcePair();
    const body = { provider: FAKE_PROVIDER_ID, code_challenge: challenge };

    expect((await mintLinkTicket(baseUrl, {}, body)).status).toBe(401);

    const actor = await actors.user();
    const unknown = await mintLinkTicket(baseUrl, actor.headers, { ...body, provider: 'nope' });
    expect(unknown.status).toBe(404);
    await expect(unknown.json()).resolves.toEqual({
      code: 'oauth_provider_not_found',
      message: MESSAGES.oauth_provider_not_found,
    });

    await ageStoredSession(sessionToken(actor.credentials.token), A_DAY_AND_AN_HOUR_MS);
    await expect(sessionUserOf(actor.headers)).resolves.toBe(actor.user.id);
    const stale = await mintLinkTicket(baseUrl, actor.headers, body);
    expect(stale.status).toBe(403);
    await expect(stale.json()).resolves.toEqual({
      code: 'PROVIDER_LINK_NEEDS_RECENT_SIGN_IN',
      message: MESSAGES.PROVIDER_LINK_NEEDS_RECENT_SIGN_IN,
    });
  });

  // The link ticket stood for the app's session: once the app signs out, the
  // link it started writes nothing (#1049).
  it('refuses with unable_to_link_account, linking nothing, when the app signs out while at the provider (#1049)', async () => {
    const actor = await actors.user();
    const claims = freshClaims();
    const { linkTicket, pair } = await mintedFor(actor);
    const start = await startAppSignIn(baseUrl, { linkTicket, pair, state: 'kept' });

    await postToAuth(baseUrl, SIGN_OUT_PATH).set(actor.headers).send({}).expect(200);
    await expect(sessionUserOf(actor.headers)).resolves.toBeUndefined();
    const app = await finishAtProvider(start, claims);

    expect(queryOf(app)).toEqual({
      error: 'unable_to_link_account',
      error_description: MESSAGES.unable_to_link_account,
      state: 'kept',
      iss: await issuer(),
    });
    await expect(linkedRows(actor.user.id, claims.sub)).resolves.toBe(0);
  });

  it('refuses a provider identity already linked to another user with account_already_linked_to_different_user (#1049)', async () => {
    const first = await actors.user();
    const second = await actors.user();
    const claims = freshClaims();
    await linkThroughTicket(first, claims);

    const result = await linkThroughTicket(second, claims);

    expect(queryOf(result.appLocation)).toEqual({
      error: 'account_already_linked_to_different_user',
      state: 'kept',
      iss: await issuer(),
    });
    await expect(linkedRows(first.user.id, claims.sub)).resolves.toBe(1);
    await expect(linkedRows(second.user.id, claims.sub)).resolves.toBe(0);
  });
});
