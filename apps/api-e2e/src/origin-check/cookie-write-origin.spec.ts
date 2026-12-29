import { ResourceType, SystemRole } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { membersPath } from '../household/household-request';
import { readArtifactShownRisks } from '../plugin/consent-act-fixtures';
import { artifactRoutes, buildArtifact, INSTALL_PATH } from '../plugin/plugin-artifact-fixtures';
import { mintApiKey } from '../support/api-key';
import { browserSessionOf } from '../support/browser-session';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

const HOUSEHOLDS_PATH = '/api/households';
const UNTRUSTED = { Origin: 'https://untrusted.e2e.invalid' };
const REFUSED = { status: 403, code: 'ORIGIN_NOT_ALLOWED' };

/**
 * Writes signed in by the session cookie, on the shipped bundle (#1948).
 *
 * A browser attaches the cookie to a form any page on the same site submits,
 * with no preflight to stop it, so the api runs such a write only for a page it
 * trusts. A form can send three kinds of request, and each is driven here: one
 * with no body, a form-encoded one and a multipart one. Each refusal is checked
 * against the database, and each has a control in which the same request from a
 * trusted page goes through, so it can't pass by being malformed.
 */
describe('a write signed in by cookie (#1948)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const { readBack, upload } = artifactRoutes(baseUrl);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const submitForm = (path: string, headers: Readonly<Record<string, string>>, fields: object) =>
    request(baseUrl).post(path).type('form').set(headers).send(fields);

  describe('a form with no body', () => {
    it('moves household ownership only from a trusted page (#1948)', async () => {
      const [owner, member] = await Promise.all([actors.user(), actors.user()]);
      const fixture = await actors.householdWithMembers({
        owner,
        name: 'About to be taken',
        members: [{ actor: member, role: SystemRole.HouseholdMember }],
      });
      const memberId = fixture.members[0].member.id;
      const { cookie, headers } = await browserSessionOf(baseUrl, owner);
      const transfer = (sent: Readonly<Record<string, string>>) =>
        submitForm(`${membersPath(fixture.household.id)}/${memberId}/transfer-ownership`, sent, {});
      const memberRole = async () =>
        (
          await db.client.householdRole.findUniqueOrThrow({
            where: { householdMemberId: memberId },
            select: { role: { select: { name: true } } },
          })
        ).role.name;

      expectErrorEnvelope(await transfer({ Cookie: cookie, ...UNTRUSTED }), REFUSED);
      await expect(memberRole()).resolves.toBe(SystemRole.HouseholdMember);

      await transfer(headers).expect(200);
      await expect(memberRole()).resolves.toBe(SystemRole.HouseholdOwner);
    });
  });

  describe('a form-encoded form', () => {
    const householdsNamed = (name: string) => db.client.household.count({ where: { name } });

    it.each<[string, Readonly<Record<string, string>>]>([
      ['an untrusted page', UNTRUSTED],
      ['a page with the opaque `null` origin', { Origin: 'null' }],
      ['another page on the same site that hides its origin', { Origin: 'null', 'Sec-Fetch-Site': 'same-site' }],
      ['a page that names itself only by an untrusted Referer', { Referer: `${UNTRUSTED.Origin}/page` }],
      // What a script sends. A browser names the page on every write (#1948).
      ['no page it names', {}],
      // better-auth can't use this bearer, and falls back to the cookie.
      [
        'an untrusted page, with an unusable bearer token beside the cookie',
        { ...UNTRUSTED, Authorization: 'Bearer x.y' },
      ],
    ])('creates no household from %s (#1948)', async (_, sent) => {
      const { cookie } = await browserSessionOf(baseUrl, await actors.user());
      const name = `Forged ${randomUUID()}`;

      expectErrorEnvelope(await submitForm(HOUSEHOLDS_PATH, { Cookie: cookie, ...sent }, { name }), REFUSED);
      await expect(householdsNamed(name)).resolves.toBe(0);
    });

    it('creates one from a trusted page (#1948)', async () => {
      const { headers } = await browserSessionOf(baseUrl, await actors.user());
      const name = `Meant ${randomUUID()}`;

      await submitForm(HOUSEHOLDS_PATH, headers, { name }).expect(201);
      await expect(householdsNamed(name)).resolves.toBe(1);
    });

    // The api's `Referrer-Policy: no-referrer` has a browser send this from a
    // form on a page the api served. better-auth accepts it on its own routes.
    it('creates one from the server’s own page, which sends the `null` origin (#1948)', async () => {
      const { cookie } = await browserSessionOf(baseUrl, await actors.user());
      const name = `Meant ${randomUUID()}`;
      const sent = { Cookie: cookie, Origin: 'null', 'Sec-Fetch-Site': 'same-origin' };

      await submitForm(HOUSEHOLDS_PATH, sent, { name }).expect(201);
      await expect(householdsNamed(name)).resolves.toBe(1);
    });

    // No page can make a browser attach either credential, so where the request
    // came from says nothing about whether its sender meant it.
    it('isn’t checked when signed in by a bearer token or an API key (#1948)', async () => {
      const user = await actors.user();
      const apiKey = await mintApiKey(baseUrl, db.client, user, {
        resourceType: ResourceType.Household,
        slugs: ['create:household'],
      });

      for (const { headers } of [user, apiKey]) {
        const name = `Meant ${randomUUID()}`;

        await submitForm(HOUSEHOLDS_PATH, { ...headers, ...UNTRUSTED }, { name }).expect(201);
        await expect(householdsNamed(name)).resolves.toBe(1);
      }
    });
  });

  describe('a server admin’s plugin routes', () => {
    it('keep an artifact a multipart form posts only from a trusted page (#1948)', async () => {
      const browser = await browserSessionOf(baseUrl, await actors.admin());
      const artifact = await buildArtifact();
      const kept = () => db.client.pluginArtifact.count({ where: { sha256: artifact.sha256 } });

      const refused = await upload({ headers: { Cookie: browser.cookie, ...UNTRUSTED } }, artifact);
      expectErrorEnvelope(refused, REFUSED);
      await expect(kept()).resolves.toBe(0);

      await upload(browser, artifact).expect(200);
      await expect(kept()).resolves.toBe(1);
    });

    // A form's fields can nest, so a page can fill in everything an install asks for.
    it('install a plugin a form names only from a trusted page (#1948)', async () => {
      const admin = await actors.admin();
      const browser = await browserSessionOf(baseUrl, admin);
      const artifact = await buildArtifact();
      await upload(admin, artifact).expect(200);
      const shownRisks = await readArtifactShownRisks(baseUrl, admin, artifact.sha256);
      // Named as a page's form names nested fields. supertest leaves the index out of a nested object's.
      const fields = Object.fromEntries([
        ['sha256', artifact.sha256],
        ...shownRisks.flatMap(({ permissionSlug, riskLevel }, index) => [
          [`shownRisks[${index}][permissionSlug]`, permissionSlug],
          [`shownRisks[${index}][riskLevel]`, riskLevel],
        ]),
      ]);
      const installed = () => db.client.plugin.count({ where: { slug: artifact.slug } });

      expectErrorEnvelope(await submitForm(INSTALL_PATH, { Cookie: browser.cookie, ...UNTRUSTED }, fields), REFUSED);
      await expect(installed()).resolves.toBe(0);
      await readBack(admin, artifact.sha256).expect(200);

      await submitForm(INSTALL_PATH, browser.headers, fields).expect(201);
      await expect(installed()).resolves.toBe(1);
    });
  });
});
