import type { DriverLogger } from '@boardgamesempire/gateway-driver-contract';
import { createFakeFetch } from '@boardgamesempire/gateway-driver-contract-testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { firstValueFrom } from 'rxjs';
import { toArray } from 'rxjs/operators';
import { BoardGameGeekDriver } from './boardgamegeek.driver';
import { parseRpgLineItemIds } from './client/bgg-xml';

const silent: DriverLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const LINE_XML = readFileSync(join(__dirname, 'mappers/fixtures/rpg-line-17181-cut.xml'), 'utf8');
const LINE_IDS = parseRpgLineItemIds(LINE_XML) ?? [];
const numberOf = (id: string) => Number(id.split(':')[1]);
const LINE_NUMBERS = LINE_IDS.map(numberOf);
const UNASKED = 1;

const { PRODUCT_KIND_ACCESSORY: ACCESSORY, PRODUCT_KIND_BOOK: BOOK } = proto.ProductKind;
const {
  RESULT_STATUS_ERROR: ERROR,
  RESULT_STATUS_RESULT: RESULT,
  RESULT_STATUS_SOURCE_DONE: DONE,
} = proto.ResultStatus;

interface Item {
  category?: number;
  line?: number;
  year?: number;
}

const itemXml = (id: number, { category = 2083, line = 17181, year = 2020 }: Item) =>
  `<item type="rpgitem" id="${id}"><name type="primary" value="Item ${id}"/><yearpublished value="${year}"/>` +
  `<link type="rpg" id="${line}" value="Line"/><link type="rpgcategory" id="${category}" value="Category"/></item>`;

interface Upstream {
  /** What `/thing` answers for an id; null leaves it out, as BGG does a thing of another type. */
  item?: (id: number) => Item | null;

  line?: string;
}

/** A driver over a stand-in BGG: `/family` answers `line`, and `/thing` the asked ids. */
const driverOver = ({ item = () => ({}), line = LINE_XML }: Upstream = {}) => {
  const fetch = createFakeFetch(({ url }) => {
    if (url.pathname.endsWith('/family')) {
      return { body: line };
    }

    const asked = (url.searchParams.get('id') ?? '').split(',').map(Number);
    const items = asked.flatMap((id) => {
      const found = item(id);
      return found ? [itemXml(id, found)] : [];
    });

    // Reversed, and with one thing nobody asked for that links to the line.
    return { body: `<items termsofuse="x">${[itemXml(UNASKED, {}), ...items.reverse()].join('')}</items>` };
  });

  const driver = new BoardGameGeekDriver({ fetch, apiKey: () => 'key', version: '0.0.0', logger: silent });
  const asked = (endpoint: string) => fetch.requests.filter(({ url }) => url.pathname.endsWith(`/${endpoint}`));

  const list = (request: Partial<proto.FetchProductsForGameRequest> = {}) =>
    firstValueFrom(
      driver
        .fetchProductsForGame({
          correlationId: 'c',
          gameExternalId: 'family:17181',
          limit: 20,
          offset: 0,
          productKinds: [],
          ...request,
        })
        .pipe(toArray()),
    );

  return { asked, list };
};

const filterOf = (filter: Partial<proto.SearchFilter>): proto.SearchFilter => ({
  platformTypes: [],
  contentTypes: [],
  gameTypes: [],
  excludedGameTypes: [],
  ...filter,
});

const ids = (frames: proto.GatewayProductResult[]) =>
  frames.filter(({ status }) => status === RESULT).map(({ product }) => product?.externalId);

describe('BoardGameGeekDriver.fetchProductsForGame (#1576)', () => {
  it('asks for one page’s details only, in the line’s order', async () => {
    const { asked, list } = driverOver();

    const frames = await list();

    expect(asked('family')).toHaveLength(1);
    expect(asked('family')[0].url.search).toBe('?id=17181&type=rpg');
    expect(asked('thing')).toHaveLength(1);
    expect(asked('thing')[0].url.searchParams.get('type')).toBe('rpgitem,rpgissue');
    expect(asked('thing')[0].url.searchParams.get('versions')).toBe('0');
    expect(ids(frames)).toEqual(LINE_IDS.slice(0, 20));
    expect(frames.at(-1)).toMatchObject({ status: DONE, total: 60, filteredAfterPaging: false });
    expect(frames[0].product).toMatchObject({
      gameLinks: [{ gameExternalId: 'family:17181', role: proto.ProductGameRole.PRODUCT_GAME_ROLE_PLAYS }],
    });
  });

  it('asks for a page larger than one request in batches', async () => {
    const { asked, list } = driverOver();

    const frames = await list({ limit: 45 });

    expect(asked('thing')).toHaveLength(3);
    expect(ids(frames)).toEqual(LINE_IDS.slice(0, 45));
  });

  it('asks for the line once for two pages', async () => {
    const { asked, list } = driverOver();

    await list();
    const second = await list({ offset: 20 });

    expect(asked('family')).toHaveLength(1);
    expect(ids(second)).toEqual(LINE_IDS.slice(20, 40));
  });

  // BGG leaves out what isn't an RPG item or issue, such as a board game. The
  // line's settings and other lines are listed under ids that are other items,
  // which link back to their own lines.
  it('keeps total and sends a short page when BGG leaves things out', async () => {
    const [left, unrelated] = [LINE_NUMBERS[1], LINE_NUMBERS[2]];
    const { list } = driverOver({
      item: (id) => (id === left ? null : id === unrelated ? { line: 118267 } : {}),
    });

    const frames = await list({ limit: 4 });

    expect(ids(frames)).toEqual([LINE_IDS[0], LINE_IDS[3]]);
    expect(frames.at(-1)).toMatchObject({ total: 60, filteredAfterPaging: false });
  });

  it('sends an empty page past the end, without asking for details', async () => {
    const { asked, list } = driverOver();

    const frames = await list({ offset: 100_000 });

    expect(frames).toEqual([{ correlationId: 'c', status: DONE, total: 60, filteredAfterPaging: false }]);
    expect(asked('thing')).toHaveLength(0);
  });

  it('says it filtered after paging only when kinds were asked for', async () => {
    const { list } = driverOver({ item: (id) => ({ category: id === LINE_NUMBERS[1] ? 2086 : 2083 }) });

    const frames = await list({ limit: 3, productKinds: [ACCESSORY] });

    expect(ids(frames)).toEqual([LINE_IDS[1]]);
    expect(frames.at(-1)).toMatchObject({ total: 60, filteredAfterPaging: true });
    expect(frames[0].filteredAfterPaging).toBe(false);
  });

  it('narrows a page by publish year and keeps total', async () => {
    const { list } = driverOver({ item: (id) => ({ year: id === LINE_NUMBERS[2] ? 2025 : 2020 }) });

    const frames = await list({ limit: 5, filter: filterOf({ publishYear: { min: 2024 } }) });

    expect(ids(frames)).toEqual([LINE_IDS[2]]);
    expect(frames.at(-1)).toMatchObject({ total: 60, filteredAfterPaging: false });
  });

  it('asks BGG nothing when tabletop RPGs are excluded', async () => {
    const { asked, list } = driverOver();

    const frames = await list({
      productKinds: [BOOK],
      filter: filterOf({ excludedGameTypes: [proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME] }),
    });

    expect(frames).toEqual([{ correlationId: 'c', status: DONE, total: 0, filteredAfterPaging: false }]);
    expect(asked('family')).toHaveLength(0);
  });

  it('has none for a line BGG doesn’t have, and asks again next time', async () => {
    const { asked, list } = driverOver({ line: '<items termsofuse="x"></items>' });

    const frames = await list();
    await list();

    expect(frames).toEqual([{ correlationId: 'c', status: DONE, total: 0, filteredAfterPaging: false }]);
    expect(asked('family')).toHaveLength(2);
  });

  it('says an unknown line asked with kinds filtered after paging, as an empty search does', async () => {
    const { list } = driverOver({ line: '<items termsofuse="x"></items>' });

    const frames = await list({ productKinds: [BOOK] });

    expect(frames).toEqual([{ correlationId: 'c', status: DONE, total: 0, filteredAfterPaging: true }]);
  });

  it('answers a throttled page with a lone RATE_LIMITED frame', async () => {
    const fetch = createFakeFetch(({ url }) =>
      url.pathname.endsWith('/family')
        ? { body: LINE_XML }
        : { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '120' } },
    );
    const driver = new BoardGameGeekDriver({ fetch, apiKey: () => 'key', version: '0.0.0', logger: silent });
    const request = { correlationId: 'c', gameExternalId: 'family:17181', limit: 40, offset: 0, productKinds: [] };

    await expect(firstValueFrom(driver.fetchProductsForGame(request).pipe(toArray()))).resolves.toEqual([
      {
        correlationId: 'c',
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs: 120_000,
        filteredAfterPaging: false,
      },
    ]);
  });

  it('answers an ERROR frame for a malformed ID, without asking BGG', async () => {
    const { asked, list } = driverOver();

    const frames = await list({ gameExternalId: 'family:0' });

    expect(frames.map(({ status }) => status)).toEqual([ERROR]);
    expect(asked('family')).toHaveLength(0);
  });

  it('fails the page whole when a batch fails', async () => {
    let answers = 0;
    const { list } = driverOver({
      item: (id) => {
        if (id === LINE_NUMBERS[25] && answers++ === 0) {
          throw new Error('BGG is down');
        }

        return {};
      },
    });

    const failed = await list({ limit: 40 });

    expect(failed.map(({ status }) => status)).toEqual([ERROR]);
  });

  it('asks for the line again after it failed', async () => {
    let calls = 0;
    const fetch = createFakeFetch(({ url }) => {
      if (url.pathname.endsWith('/family')) {
        return calls++ === 0 ? { status: 500, statusText: 'Internal Server Error' } : { body: LINE_XML };
      }

      return { body: '<items termsofuse="x"></items>' };
    });
    const driver = new BoardGameGeekDriver({ fetch, apiKey: () => 'key', version: '0.0.0', logger: silent });
    const request = { correlationId: 'c', gameExternalId: 'family:17181', limit: 1, offset: 0, productKinds: [] };
    const list = () => firstValueFrom(driver.fetchProductsForGame(request).pipe(toArray()));

    expect((await list()).map(({ status }) => status)).toEqual([ERROR]);
    expect((await list()).at(-1)).toMatchObject({ status: DONE, total: 60 });
  });
});

const GAME_XML = readFileSync(join(__dirname, 'mappers/fixtures/thing-266192-cut.xml'), 'utf8');
const ACCESSORY_IDS = [...GAME_XML.matchAll(/<link type="boardgameaccessory" id="(\d+)"/g)].map(
  ([, id]) => `thing:${id}`,
);

/** A driver over a stand-in BGG: asked for board games it answers `game`, and otherwise the asked accessories. */
const accessoriesOver = (game: string = GAME_XML) => {
  const fetch = createFakeFetch(({ url }) => {
    if (url.searchParams.get('type') === 'boardgame,boardgameexpansion') {
      return { body: game };
    }

    const items = (url.searchParams.get('id') ?? '')
      .split(',')
      .map(
        (id) =>
          `<item type="boardgameaccessory" id="${id}"><name type="primary" value="Accessory ${id}"/>` +
          '<link type="boardgameaccessory" id="266192" value="Wingspan" inbound="true"/></item>',
      );
    const unasked = '<item type="boardgameaccessory" id="1"><name type="primary" value="Unasked"/></item>';

    // Reversed, and with one thing nobody asked for.
    return { body: `<items termsofuse="x">${[unasked, ...items.reverse()].join('')}</items>` };
  });

  const driver = new BoardGameGeekDriver({ fetch, apiKey: () => 'key', version: '0.0.0', logger: silent });
  const askedTypes = () => fetch.requests.map(({ url }) => url.searchParams.get('type'));

  const list = (request: Partial<proto.FetchProductsForGameRequest> = {}) =>
    firstValueFrom(
      driver
        .fetchProductsForGame({
          correlationId: 'c',
          gameExternalId: 'thing:266192',
          limit: 20,
          offset: 0,
          productKinds: [],
          ...request,
        })
        .pipe(toArray()),
    );

  return { askedTypes, fetch, list };
};

describe('BoardGameGeekDriver.fetchProductsForGame for a board game (#1580)', () => {
  it('lists a board game’s accessories one page at a time', async () => {
    const { askedTypes, fetch, list } = accessoriesOver();

    const first = await list();
    const second = await list({ offset: 20 });

    expect(ACCESSORY_IDS).toHaveLength(25);
    expect(ids(first)).toEqual(ACCESSORY_IDS.slice(0, 20));
    expect(ids(second)).toEqual(ACCESSORY_IDS.slice(20));
    expect(first.at(-1)).toMatchObject({ status: DONE, total: 25, filteredAfterPaging: false });
    expect(second.at(-1)).toMatchObject({ status: DONE, total: 25 });
    // The game once, then a page of accessories each time.
    expect(askedTypes()).toEqual(['boardgame,boardgameexpansion', 'boardgameaccessory', 'boardgameaccessory']);
    expect(fetch.requests[0].url.searchParams.get('versions')).toBe('0');
    expect(first[0].product).toMatchObject({
      kind: ACCESSORY,
      gameLinks: [{ gameExternalId: 'thing:266192', role: proto.ProductGameRole.PRODUCT_GAME_ROLE_SUPPORTS }],
    });
  });

  it('says it filtered after paging when accessories were asked for by kind', async () => {
    const { list } = accessoriesOver();

    const frames = await list({ productKinds: [ACCESSORY] });

    expect(ids(frames)).toHaveLength(20);
    expect(frames.at(-1)).toMatchObject({ total: 25, filteredAfterPaging: true });
  });

  it.each([
    ['board games are excluded', { filter: filterOf({ excludedGameTypes: [proto.GameType.GAME_TYPE_BOARD_GAME] }) }],
    [
      'only tabletop RPGs are wanted',
      { filter: filterOf({ gameTypes: [proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME] }) },
    ],
    ['the kinds asked for leave accessories out', { productKinds: [BOOK] }],
  ])('asks BGG nothing when %s', async (_, request) => {
    const { askedTypes, list } = accessoriesOver();

    const frames = await list(request);

    expect(frames).toEqual([{ correlationId: 'c', status: DONE, total: 0, filteredAfterPaging: false }]);
    expect(askedTypes()).toEqual([]);
  });

  it('has none for a game BGG doesn’t have, and asks again next time', async () => {
    const { askedTypes, list } = accessoriesOver('<items termsofuse="x"></items>');

    const frames = await list();
    await list();

    expect(frames).toEqual([{ correlationId: 'c', status: DONE, total: 0, filteredAfterPaging: false }]);
    expect(askedTypes()).toHaveLength(2);
  });

  it('answers a throttled game with a lone RATE_LIMITED frame, and asks again next time', async () => {
    const fetch = createFakeFetch(() => ({
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'retry-after': '120' },
    }));
    const driver = new BoardGameGeekDriver({ fetch, apiKey: () => 'key', version: '0.0.0', logger: silent });
    const request = { correlationId: 'c', gameExternalId: 'thing:266192', limit: 20, offset: 0, productKinds: [] };
    const list = () => firstValueFrom(driver.fetchProductsForGame(request).pipe(toArray()));

    const frames = await list();
    const asked = fetch.requests.length;
    await list();

    expect(frames).toEqual([
      {
        correlationId: 'c',
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs: 120_000,
        filteredAfterPaging: false,
      },
    ]);
    expect(fetch.requests.length).toBeGreaterThan(asked);
  });
});
