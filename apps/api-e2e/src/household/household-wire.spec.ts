import type { HttpResponseLike } from './household-wire';
import {
  constraintTargetNames,
  createEnvelope,
  deleteEnvelope,
  excludedGameEnvelope,
  excludedGamesEnvelope,
  gamePoolEnvelope,
  HOUSEHOLD_CLIENT_REQUEST_ID_CONSTRAINT,
  listEnvelope,
  memberEnvelope,
  memberGameSampleIds,
  readEnvelope,
  restorableListEnvelope,
} from './household-wire';

/**
 * The happy paths here are exercised on every assertion of every household
 * suite, so this file covers what a green suite never reaches: the failure
 * branches. Their whole value is the message they produce, and an unreachable
 * error path that formats badly is worse than none — it turns an envelope
 * change into a confusing test failure instead of a clear one.
 */
describe('household wire parsers (pure logic)', () => {
  const response = (body: unknown, status = 200): HttpResponseLike => ({ status, body });

  describe('createEnvelope', () => {
    it('returns the household and message from a well-formed envelope', () => {
      const parsed = createEnvelope(response({ message: 'created', household: { id: 'h1', name: 'n' } }, 201), 'POST');

      expect(parsed.household.id).toBe('h1');
      expect(parsed.message).toBe('created');
    });

    it('names the missing key, the status, and the file to update', () => {
      const act = () => createEnvelope(response({ data: { id: 'h1' } }, 201), 'POST /api/households');

      expect(act).toThrow(/POST \/api\/households returned 201/);
      expect(act).toThrow(/no 'household' object with a string id/);
      expect(act).toThrow(/household-wire\.ts/);
    });

    it('rejects a household whose id is absent or not a string', () => {
      expect(() => createEnvelope(response({ message: 'm', household: {} }), 'POST')).toThrow(/string id/);
      expect(() => createEnvelope(response({ message: 'm', household: { id: 42 } }), 'POST')).toThrow(/string id/);
      expect(() => createEnvelope(response({ message: 'm', household: { id: '' } }), 'POST')).toThrow(/string id/);
    });

    it('rejects a missing message rather than defaulting it', () => {
      // The message is part of the envelope contract the replay case asserts;
      // a replay must be indistinguishable from a create, and that
      // is only checkable if its absence is an error rather than undefined.
      expect(() => createEnvelope(response({ household: { id: 'h1' } }), 'POST')).toThrow(/no 'message' string/);
    });

    it('rejects a non-object body, including an array', () => {
      expect(() => createEnvelope(response('gateway timeout', 504), 'POST')).toThrow(/body is not an object/);
      expect(() => createEnvelope(response([{ id: 'h1' }]), 'POST')).toThrow(/body is not an object/);
    });

    it('includes a truncated body preview and survives an unserializable one', () => {
      expect(() => createEnvelope(response({ note: 'x'.repeat(1_000) }), 'POST')).toThrow(/x{50}/);

      const circular: Record<string, unknown> = {};
      circular['self'] = circular;
      expect(() => createEnvelope(response(circular), 'POST')).toThrow(/unserializable body/);
    });
  });

  describe('deleteEnvelope', () => {
    const household = { id: 'h1' };

    it('returns the window end, or null when the delete issued none', () => {
      const until = '2026-10-27T12:00:00.000Z';

      expect(
        deleteEnvelope(response({ message: 'm', household, restorableUntil: until }), 'DELETE').restorableUntil,
      ).toBe(until);
      expect(
        deleteEnvelope(response({ message: 'm', household, restorableUntil: null }), 'DELETE').restorableUntil,
      ).toBeNull();
    });

    it('rejects a missing restorableUntil rather than reading it as null', () => {
      // Absent and null mean different things to a client: absent would
      // silently hide an undo that exists.
      expect(() => deleteEnvelope(response({ message: 'm', household }), 'DELETE')).toThrow(/no 'restorableUntil' key/);
    });

    it('rejects a restorableUntil that is not a timestamp', () => {
      for (const restorableUntil of ['soon', 1_700_000_000_000, {}]) {
        expect(() => deleteEnvelope(response({ message: 'm', household, restorableUntil }), 'DELETE')).toThrow(
          /neither null nor a timestamp/,
        );
      }
    });
  });

  describe('readEnvelope', () => {
    it('accepts a detail envelope carrying the members embed', () => {
      const parsed = readEnvelope(response({ household: { id: 'h1', members: [], languageTag: null } }), 'GET');

      expect(parsed.household.members).toEqual([]);
      expect(parsed.household.languageTag).toBeNull();
    });

    it('rejects a household without the members embed', () => {
      // getHouseholdById always includes members; a body without them means the
      // include changed, and the member-role assertions would quietly read
      // undefined instead of failing here.
      expect(() => readEnvelope(response({ household: { id: 'h1' } }), 'GET')).toThrow(/no 'members' array/);
    });

    it('rejects a household that carries invites, even an empty list (#665)', () => {
      // The key, not the rows: an empty list today is the household's invites
      // reaching every reader of it once one is sent.
      expect(() => readEnvelope(response({ household: { id: 'h1', members: [], invites: [] } }), 'GET')).toThrow(
        /an 'invites' key/,
      );
    });

    it('rejects a roster entry that carries its excluded games, even none (#868)', () => {
      const body = response({ household: { id: 'h1', members: [{ userId: 'u1', excludedFromHouseholds: [] }] } });

      expect(() => readEnvelope(body, 'GET')).toThrow(/an 'excludedFromHouseholds' key/);
    });

    it('rejects a roster entry that is not an object', () => {
      expect(() => readEnvelope(response({ household: { id: 'h1', members: ['u1'] } }), 'GET')).toThrow(
        /a roster entry is not an object/,
      );
    });
  });

  describe('memberEnvelope', () => {
    const member = { id: 'm1', userId: 'u1', householdId: 'h1', role: null };

    it('returns the deleted membership and the message', () => {
      const parsed = memberEnvelope(response({ message: 'You have left the household', member }), 'DELETE');

      expect(parsed.member.id).toBe('m1');
      expect(parsed.member.userId).toBe('u1');
      expect(parsed.message).toBe('You have left the household');
    });

    it('rejects a membership without a string id', () => {
      expect(() => memberEnvelope(response({ message: 'm', member: { userId: 'u1' } }), 'DELETE')).toThrow(
        /no 'member' object with a string id and userId/,
      );
    });

    it('rejects a membership without a string userId', () => {
      // The leave cases assert whose membership went; without this check an
      // absent userId would reach them as undefined.
      for (const userId of [undefined, '', 7]) {
        expect(() => memberEnvelope(response({ message: 'm', member: { id: 'm1', userId } }), 'DELETE')).toThrow(
          /no 'member' object with a string id and userId/,
        );
      }
    });

    it('rejects a missing message', () => {
      expect(() => memberEnvelope(response({ member }), 'DELETE')).toThrow(/no 'message' string/);
    });

    it('rejects a non-object body', () => {
      expect(() => memberEnvelope(response([member]), 'DELETE')).toThrow(/body is not an object/);
    });
  });

  describe('memberGameSampleIds', () => {
    const detail = (members: unknown[]) => response({ household: { id: 'h1', members } });

    it("returns the ids of the named member's sample", () => {
      const body = detail([
        { userId: 'u1', user: { id: 'u1', gameCollections: [{ id: 'gc-1' }] } },
        { userId: 'u2', user: { id: 'u2', gameCollections: [{ id: 'gc-2' }, { id: 'gc-3' }] } },
      ]);

      expect(memberGameSampleIds(body, 'GET', 'u2')).toEqual(['gc-2', 'gc-3']);
    });

    // The suite asserts which entries a sample does NOT show, and each of
    // those checks passes against a member or sample that was never returned.
    it('rejects a household without the named member', () => {
      expect(() => memberGameSampleIds(detail([]), 'GET', 'u1')).toThrow(/no member with userId 'u1'/);
    });

    it('rejects a member without the sample embed', () => {
      expect(() => memberGameSampleIds(detail([{ userId: 'u1', user: { id: 'u1' } }]), 'GET', 'u1')).toThrow(
        /no 'user\.gameCollections' array/,
      );
    });

    it('rejects a sampled game without a string id', () => {
      const body = detail([{ userId: 'u1', user: { id: 'u1', gameCollections: [{}] } }]);

      expect(() => memberGameSampleIds(body, 'GET', 'u1')).toThrow(/has no string id/);
    });
  });

  describe('listEnvelope', () => {
    const PAGINATION = { page: 1, limit: 25, total: 1, totalPages: 1, hasMore: false };

    it('accepts an empty list and a populated one', () => {
      expect(listEnvelope(response({ households: [], pagination: PAGINATION }), 'GET').households).toEqual([]);
      expect(
        listEnvelope(response({ households: [{ id: 'h1' }], pagination: PAGINATION }), 'GET').households,
      ).toHaveLength(1);
    });

    it('rejects a body whose households key is absent or not an array', () => {
      expect(() => listEnvelope(response({}), 'GET')).toThrow(/no 'households' array/);
      expect(() => listEnvelope(response({ households: { id: 'h1' } }), 'GET')).toThrow(/no 'households' array/);
    });

    it('rejects a list with a malformed entry rather than carrying it through', () => {
      expect(() => listEnvelope(response({ households: [{ id: 'h1' }, null], pagination: PAGINATION }), 'GET')).toThrow(
        /not an object/,
      );
    });

    // #230: the envelope is the contract the endpoint gained, so a response
    // missing it is a regression rather than an older-but-valid shape.
    it('carries the pagination envelope through', () => {
      expect(listEnvelope(response({ households: [{ id: 'h1' }], pagination: PAGINATION }), 'GET').pagination).toEqual(
        PAGINATION,
      );
    });

    it('rejects a body with no pagination envelope', () => {
      expect(() => listEnvelope(response({ households: [] }), 'GET')).toThrow(/no 'pagination' envelope/);
    });

    // The arithmetic is part of the contract, so a body that satisfies the types
    // and contradicts itself is still a server bug worth failing on.
    it('rejects a page number below one', () => {
      expect(() => listEnvelope(response({ households: [], pagination: { ...PAGINATION, page: 0 } }), 'GET')).toThrow(
        /no 'pagination' envelope/,
      );
    });

    it('rejects a zero page size', () => {
      expect(() => listEnvelope(response({ households: [], pagination: { ...PAGINATION, limit: 0 } }), 'GET')).toThrow(
        /no 'pagination' envelope/,
      );
    });

    it('rejects a totalPages that contradicts total and limit', () => {
      expect(() =>
        listEnvelope(
          response({ households: [], pagination: { page: 1, limit: 25, total: 60, totalPages: 1, hasMore: true } }),
          'GET',
        ),
      ).toThrow(/no 'pagination' envelope/);
    });

    it('rejects a hasMore that disagrees with the page count', () => {
      expect(() =>
        listEnvelope(
          response({ households: [], pagination: { page: 3, limit: 25, total: 60, totalPages: 3, hasMore: true } }),
          'GET',
        ),
      ).toThrow(/no 'pagination' envelope/);
    });

    it('accepts a coherent middle page', () => {
      const middle = { page: 2, limit: 25, total: 60, totalPages: 3, hasMore: true };

      expect(listEnvelope(response({ households: [], pagination: middle }), 'GET').pagination).toEqual(middle);
    });

    it('accepts an empty result reporting zero pages', () => {
      const empty = { page: 1, limit: 25, total: 0, totalPages: 0, hasMore: false };

      expect(listEnvelope(response({ households: [], pagination: empty }), 'GET').pagination).toEqual(empty);
    });

    it('rejects a page carrying more rows than its own limit', () => {
      expect(() =>
        listEnvelope(
          response({
            households: [{ id: 'h1' }, { id: 'h2' }],
            pagination: { page: 1, limit: 1, total: 2, totalPages: 2, hasMore: true },
          }),
          'GET',
        ),
      ).toThrow(/more than its pagination limit/);
    });

    it('accepts a page filled exactly to its limit', () => {
      const full = { page: 1, limit: 2, total: 2, totalPages: 1, hasMore: false };

      expect(
        listEnvelope(response({ households: [{ id: 'h1' }, { id: 'h2' }], pagination: full }), 'GET').households,
      ).toHaveLength(2);
    });

    it('rejects rows arriving under a total that cannot account for them', () => {
      expect(() =>
        listEnvelope(
          response({
            households: [{ id: 'h1' }],
            pagination: { page: 1, limit: 25, total: 0, totalPages: 0, hasMore: false },
          }),
          'GET',
        ),
      ).toThrow(/more than the total of 0/);
    });

    it('rejects rows outnumbering the total even when the page fits its limit', () => {
      expect(() =>
        listEnvelope(
          response({
            households: [{ id: 'h1' }, { id: 'h2' }, { id: 'h3' }],
            pagination: { page: 1, limit: 25, total: 2, totalPages: 1, hasMore: false },
          }),
          'GET',
        ),
      ).toThrow(/more than the total of 2/);
    });

    it('rejects rows on a page after the last one', () => {
      expect(() =>
        listEnvelope(
          response({
            households: [{ id: 'h1' }],
            pagination: { page: 2, limit: 25, total: 1, totalPages: 1, hasMore: false },
          }),
          'GET',
        ),
      ).toThrow(/after its final page 1/);
    });

    // The case a dropped `skip` produces: a full page of rows that fits both the
    // limit and the total, but arrives on a page that should be past the end.
    it('rejects a full page arriving beyond the final page', () => {
      expect(() =>
        listEnvelope(
          response({
            households: [{ id: 'h1' }, { id: 'h2' }],
            pagination: { page: 5, limit: 2, total: 8, totalPages: 4, hasMore: false },
          }),
          'GET',
        ),
      ).toThrow(/after its final page 4/);
    });

    it('accepts an empty page past the end, which is the honest answer', () => {
      const pastEnd = { page: 9, limit: 25, total: 30, totalPages: 2, hasMore: false };

      expect(listEnvelope(response({ households: [], pagination: pastEnd }), 'GET').pagination).toEqual(pastEnd);
    });

    it('rejects a pagination envelope with a mistyped member', () => {
      expect(() =>
        listEnvelope(response({ households: [], pagination: { ...PAGINATION, hasMore: 'yes' } }), 'GET'),
      ).toThrow(/no 'pagination' envelope/);
      expect(() =>
        listEnvelope(response({ households: [], pagination: { ...PAGINATION, total: '3' } }), 'GET'),
      ).toThrow(/no 'pagination' envelope/);
    });
  });

  describe('restorableListEnvelope', () => {
    const PAGINATION = { page: 1, limit: 25, total: 1, totalPages: 1, hasMore: false };
    const list = (row: Record<string, unknown>) => response({ households: [row], pagination: PAGINATION });

    it('returns each row’s window end, or null for a grant with no end date', () => {
      const until = '2026-11-15T12:00:00.000Z';

      expect(
        restorableListEnvelope(list({ id: 'h1', members: [], restorableUntil: until }), 'GET').households[0]
          .restorableUntil,
      ).toBe(until);
      expect(
        restorableListEnvelope(list({ id: 'h1', members: [], restorableUntil: null }), 'GET').households[0]
          .restorableUntil,
      ).toBeNull();
    });

    it('rejects a row with no roster', () => {
      expect(() => restorableListEnvelope(list({ id: 'h1', restorableUntil: null }), 'GET')).toThrow(
        /household 'h1' carried no 'members' array/,
      );
    });

    it('rejects a missing restorableUntil rather than reading it as a window with no end', () => {
      expect(() => restorableListEnvelope(list({ id: 'h1', members: [] }), 'GET')).toThrow(
        /household 'h1' carried no 'restorableUntil' key/,
      );
    });

    it('rejects a restorableUntil that is not a timestamp', () => {
      for (const restorableUntil of ['soon', 1_700_000_000_000, {}]) {
        expect(() => restorableListEnvelope(list({ id: 'h1', members: [], restorableUntil }), 'GET')).toThrow(
          /household 'h1' carried a 'restorableUntil' that is neither null nor a timestamp/,
        );
      }
    });
  });

  describe('excludedGameEnvelope and excludedGamesEnvelope', () => {
    const excludedGame = {
      collectionEntryId: 'gc-1',
      entity: 'game',
      reason: null,
      excludedAt: '2026-11-23T12:00:00.000Z',
      platformGame: { id: 'pg-1', game: { id: 'g1', title: 't', thumbnail: null, description: null } },
      product: null,
      productId: null,
    };

    it('returns the excluded game and the message, or the list (#170)', () => {
      expect(excludedGameEnvelope(response({ message: 'm', excludedGame }, 201), 'POST').excludedGame).toEqual(
        excludedGame,
      );
      expect(excludedGamesEnvelope(response({ excludedGames: [excludedGame] }), 'GET').excludedGames).toEqual([
        excludedGame,
      ]);
    });

    it('returns an excluded entry for a product, which carries the product and no platform game (#1573)', () => {
      const forProduct = {
        ...excludedGame,
        entity: 'product',
        platformGame: null,
        product: { id: 'prod-1', title: 't' },
        productId: 'prod-1',
      };

      expect(excludedGamesEnvelope(response({ excludedGames: [forProduct] }), 'GET').excludedGames).toEqual([
        forProduct,
      ]);
    });

    // A missing reason would read as "no reason" in a test that cleared one
    // (#170), so it fails here rather than passing as undefined.
    it('rejects an excluded game without a reason key, an entry id or its game (#170)', () => {
      const noReason = Object.fromEntries(Object.entries(excludedGame).filter(([key]) => key !== 'reason'));

      for (const broken of [
        noReason,
        { ...excludedGame, collectionEntryId: '' },
        { ...excludedGame, platformGame: {} },
        { ...excludedGame, entity: 'product' },
        { ...excludedGame, product: { id: 'prod-1' } },
      ]) {
        expect(() => excludedGameEnvelope(response({ message: 'm', excludedGame: broken }), 'POST')).toThrow(
          /no 'excludedGame' with a string collectionEntryId/,
        );
        expect(() => excludedGamesEnvelope(response({ excludedGames: [broken] }), 'GET')).toThrow(
          /one of its excluded games/,
        );
      }
    });

    it('rejects a missing message or list (#170)', () => {
      expect(() => excludedGameEnvelope(response({ excludedGame }), 'POST')).toThrow(/no 'message' string/);
      expect(() => excludedGamesEnvelope(response({}), 'GET')).toThrow(/no 'excludedGames' array/);
    });
  });

  describe('gamePoolEnvelope', () => {
    const PAGINATION = { page: 1, limit: 25, total: 1, totalPages: 1, hasMore: false };
    const owner = {
      memberId: 'm1',
      collectionEntryId: 'gc-1',
      user: { id: 'u1', username: 'u', profile: null },
      platform: { id: 'p1', name: 'Tabletop' },
    };
    const row = { id: 'g1', title: 't', thumbnail: null, description: null, owners: [owner] };

    it('returns the rows and the pagination (#367)', () => {
      const parsed = gamePoolEnvelope(response({ games: [row], pagination: PAGINATION }), 'GET');

      expect(parsed.games).toEqual([row]);
      expect(parsed.pagination).toEqual(PAGINATION);
    });

    // A game is in the game pool only through an entry, so a row with no
    // owner is one the read should not have counted (#367).
    it('rejects a row with no owners, or an owner without its ids (#367)', () => {
      for (const owners of [undefined, [], [{ ...owner, memberId: '' }], [{ ...owner, platform: null }]]) {
        expect(() =>
          gamePoolEnvelope(response({ games: [{ ...row, owners }], pagination: PAGINATION }), 'GET'),
        ).toThrow(/owners/);
      }
    });

    it('rejects a page longer than its total, or no pagination (#367)', () => {
      expect(() =>
        gamePoolEnvelope(response({ games: [row, { ...row, id: 'g2' }], pagination: PAGINATION }), 'GET'),
      ).toThrow(/more than its limit 25 or total 1/);
      expect(() => gamePoolEnvelope(response({ games: [] }), 'GET')).toThrow(/no 'pagination' envelope/);
    });
  });

  describe('constraintTargetNames', () => {
    it('wraps a string target', () => {
      expect(constraintTargetNames(HOUSEHOLD_CLIENT_REQUEST_ID_CONSTRAINT)).toEqual([
        HOUSEHOLD_CLIENT_REQUEST_ID_CONSTRAINT,
      ]);
    });

    it('keeps only the string entries of an array target', () => {
      expect(constraintTargetNames(['created_by_id', 'client_request_id'])).toEqual([
        'created_by_id',
        'client_request_id',
      ]);
      expect(constraintTargetNames(['client_request_id', 7, null])).toEqual(['client_request_id']);
    });

    it('yields nothing for an absent or unrecognized target', () => {
      expect(constraintTargetNames(undefined)).toEqual([]);
      expect(constraintTargetNames({ fields: ['client_request_id'] })).toEqual([]);
    });
  });

  it('returns nothing for the shape Prisma actually reports', () => {
    // The measured case (2026-08-10): no `meta` at all, and therefore no names.
    // This is what the e2e probe asserts against a real database; pinning it
    // here too keeps the normalizer honest without needing Postgres.
    expect(constraintTargetNames(undefined)).toEqual([]);
  });
});
