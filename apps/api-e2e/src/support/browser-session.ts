import type { SessionActor } from '@bge/testing-e2e';
import { originHeader, SET_AUTH_TOKEN_HEADER } from '@bge/testing-e2e';
import { postToAuth } from './auth-routes';
import { sessionCookieOf } from './sign-in-provider';

const SIGN_IN_PATH = '/api/auth/sign-in/email';

export interface BrowserSession {
  /** The session cookie, as `name=value`. On its own, it lets a test choose the origin, or leave it out. */
  readonly cookie: string;

  /** What a page the server serves sends with every write: the cookie, and that page's origin. */
  readonly headers: { readonly Cookie: string; readonly Origin: string };

  /** The same session's token, as a bearer client sends it. */
  readonly token: string;
}

/** Signs `actor` in with their email and password, as a browser does, for a new session of their own (#285). */
export async function browserSessionOf(baseUrl: string, actor: SessionActor): Promise<BrowserSession> {
  const response = await postToAuth(baseUrl, SIGN_IN_PATH).send({ email: actor.user.email, password: actor.password });
  const cookie = sessionCookieOf(response.headers['set-cookie']);
  const token = response.headers[SET_AUTH_TOKEN_HEADER];

  if (response.status !== 200 || !cookie || !token) {
    throw new Error(`sign-in failed for ${actor.user.email}: ${response.status} ${JSON.stringify(response.body)}`);
  }

  return { cookie, headers: { Cookie: cookie, ...originHeader(baseUrl) }, token };
}
