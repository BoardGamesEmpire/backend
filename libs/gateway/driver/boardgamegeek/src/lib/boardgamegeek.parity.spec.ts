import type { DriverLogger, UpstreamFetch } from '@boardgamesempire/gateway-driver-contract';
import {
  createRecordingFetch,
  expectGolden,
  isRecordingUpstream,
  writeFixture,
} from '@boardgamesempire/gateway-driver-contract-testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { join } from 'node:path';
import { firstValueFrom, lastValueFrom, toArray } from 'rxjs';
import { BoardGameGeekDriver } from './boardgamegeek.driver';
import { bggFixtureFetch } from './testing/bgg-fixture-fetch';
import { bggFixtureKey } from './testing/bgg-fixture-key';

/**
 * The driver sends what the BoardGameGeek remote DataGateway sent before its
 * code moved here: the goldens were recorded from its app, over the same
 * upstream fixtures, with the same requests (#1082).
 *
 * Two differences are intended. Text the old parser turned into a number now
 * arrives as BGG sent it (#863); Tzolk'in's fixtures hold no such text, so it
 * changes no golden. And BGG's thing, family and version ids carry their
 * scheme, which every golden with such an id shows (#1567).
 *
 * To record the goldens again from this driver, run this spec with
 * `BGE_RECORD_GOLDEN=true`, then review the diff. To record BGG's answers
 * again too, add `BGE_RECORD_UPSTREAM=true` and `BOARDGAMEGEEK_API_KEY`: the
 * driver then asks BGG itself, through a recording fetch.
 */
const TESTING = join(__dirname, '..', 'testing');
const FIXTURES = join(TESTING, 'fixtures');
const golden = (name: string) => join(TESTING, 'golden', name);

/** BGG asks for a pause between calls; recording keeps to it, so a 429 can't end up in a golden (#1082). */
const RECORDING_PAUSE_MS = 2500;

const paced: UpstreamFetch = async (url, request) => {
  await new Promise((resolve) => setTimeout(resolve, RECORDING_PAUSE_MS));
  return fetch(url, request);
};

/** BGG's recorded answers, or BGG itself while recording, each answer kept as its fixture. */
const upstream = (): UpstreamFetch =>
  isRecordingUpstream()
    ? createRecordingFetch(({ url }, body) => writeFixture(FIXTURES, `${bggFixtureKey(url)}.xml`, body), paced)
    : bggFixtureFetch(FIXTURES);

const silent: DriverLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

describe("BoardGameGeekDriver matches the BoardGameGeek remote DataGateway's recorded output", () => {
  const correlationId = 'golden';
  const driver = new BoardGameGeekDriver({
    fetch: upstream(),
    apiKey: () => (isRecordingUpstream() ? (process.env.BOARDGAMEGEEK_API_KEY ?? '') : 'golden-key'),
    version: '0.0.0-golden',
    logger: silent,
  });

  jest.setTimeout(isRecordingUpstream() ? 120_000 : 5_000);

  // Ping's timestamp changes on every call, so ping has no golden (#1082).

  it('describe', async () => {
    expectGolden(golden('describe.json'), await firstValueFrom(driver.describe({ correlationId })));
  });

  it('listLanguages', async () => {
    expectGolden(golden('list-languages.json'), await firstValueFrom(driver.listLanguages({ correlationId })));
  });

  it('listPlatforms', async () => {
    expectGolden(golden('list-platforms.json'), await firstValueFrom(driver.listPlatforms({ correlationId })));
  });

  it('listCategories', async () => {
    expectGolden(golden('list-categories.json'), await firstValueFrom(driver.listCategories({ correlationId })));
  });

  it('listMechanics', async () => {
    expectGolden(golden('list-mechanics.json'), await firstValueFrom(driver.listMechanics({ correlationId })));
  });

  it("searchGames for Tzolk'in", async () => {
    const frames = await lastValueFrom(
      driver.searchGames({ correlationId, query: "Tzolk'in", limit: 5 }).pipe(toArray()),
    );

    expectGolden(golden('search-tzolkin.json'), frames);
  });

  it("searchGames for Tzolk'in's expansions", async () => {
    const filter: proto.SearchFilter = {
      platformTypes: [],
      contentTypes: [proto.ContentType.CONTENT_TYPE_EXPANSION],
      gameTypes: [],
      excludedGameTypes: [],
    };
    const frames = await lastValueFrom(
      driver.searchGames({ correlationId, query: "Tzolk'in", limit: 5, filter }).pipe(toArray()),
    );

    expectGolden(golden('search-tzolkin-expansions.json'), frames);
  });

  // New with #1575, so its golden is the driver's own, recorded from BGG's answers.
  it('searchGames for Dungeon Crawler Carl, whose RPG line is on the first page', async () => {
    const frames = await lastValueFrom(
      driver.searchGames({ correlationId, query: 'Dungeon Crawler Carl' }).pipe(toArray()),
    );

    expect(frames.map(({ game }) => game?.externalId)).toEqual([
      'thing:459928',
      'family:118267',
      'thing:469120',
      'thing:469121',
      undefined,
    ]);
    expectGolden(golden('search-dungeon-crawler-carl.json'), frames);
  });

  // Its fixture is the request the driver made before it knew RPG lines (#1575).
  it('searchGames for Dungeon Crawler Carl with the game types the api leaves out by default', async () => {
    const filter: proto.SearchFilter = {
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [
        proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
        proto.GameType.GAME_TYPE_TRADING_CARD_GAME,
      ],
    };
    const frames = await lastValueFrom(
      driver.searchGames({ correlationId, query: 'Dungeon Crawler Carl', filter }).pipe(toArray()),
    );

    expect(frames.map(({ game }) => game?.externalId)).toEqual([
      'thing:459928',
      'thing:469120',
      'thing:469121',
      undefined,
    ]);
  });

  it("fetchGame for Tzolk'in", async () => {
    expectGolden(
      golden('fetch-126163.json'),
      await firstValueFrom(driver.fetchGame({ correlationId, externalId: 'thing:126163' })),
    );
  });

  it('fetchGame for an id BGG has no game for', async () => {
    expectGolden(
      golden('fetch-unknown.json'),
      await firstValueFrom(driver.fetchGame({ correlationId, externalId: 'thing:999999999' })),
    );
  });

  // New with #1575, so its golden is the driver's own, recorded from BGG's answer.
  it('fetchGame for the Dungeon Crawler Carl RPG line', async () => {
    expectGolden(
      golden('fetch-rpg-line-118267.json'),
      await firstValueFrom(driver.fetchGame({ correlationId, externalId: 'family:118267' })),
    );
  });

  it("fetchExpansions for Tzolk'in", async () => {
    const frames = await lastValueFrom(
      driver.fetchExpansions({ correlationId, baseExternalId: 'thing:126163' }).pipe(toArray()),
    );

    expectGolden(golden('expansions-126163.json'), frames);
  });

  // New with #1450, so it has no old app's output to match: its golden is the
  // driver's own, recorded from BGG's answers (the family and its games).
  it("fetchFamilyGames for Tzolk'in's family", async () => {
    const frames = await lastValueFrom(
      driver
        .fetchFamilyGames({ correlationId, familyExternalId: 'family:60542', limit: 20, offset: 0 })
        .pipe(toArray()),
    );

    expectGolden(golden('family-games-60542.json'), frames);
  });

  // The pages the driver contract asks for (#1450): its second page-sized
  // slice, and an offset past the end, which asks BGG for no game.
  it("fetchFamilyGames for Tzolk'in's family, 2 games from the second", async () => {
    const frames = await lastValueFrom(
      driver.fetchFamilyGames({ correlationId, familyExternalId: 'family:60542', limit: 2, offset: 1 }).pipe(toArray()),
    );

    expectGolden(golden('family-games-60542-page.json'), frames);
  });

  it("fetchFamilyGames for Tzolk'in's family, past its end", async () => {
    const frames = await lastValueFrom(
      driver
        .fetchFamilyGames({ correlationId, familyExternalId: 'family:60542', limit: 20, offset: 100_000 })
        .pipe(toArray()),
    );

    expectGolden(golden('family-games-60542-past-end.json'), frames);
  });

  // New with #1576, so their goldens are the driver's own, recorded from BGG's answers.
  it('searchProducts for Dungeon Crawler Carl', async () => {
    const frames = await lastValueFrom(
      driver.searchProducts({ correlationId, query: 'Dungeon Crawler Carl', productKinds: [] }).pipe(toArray()),
    );

    expectGolden(golden('search-products-dungeon-crawler-carl.json'), frames);
  });

  it('fetchProduct for the Dungeon Crawler Carl Starter Set', async () => {
    expectGolden(
      golden('fetch-product-472442.json'),
      await firstValueFrom(driver.fetchProduct({ correlationId, externalId: 'thing:472442' })),
    );
  });

  it('fetchProductsForGame for the Dungeon Crawler Carl RPG line', async () => {
    const frames = await lastValueFrom(
      driver
        .fetchProductsForGame({
          correlationId,
          gameExternalId: 'family:118267',
          limit: 20,
          offset: 0,
          productKinds: [],
        })
        .pipe(toArray()),
    );

    expectGolden(golden('products-family-118267.json'), frames);
  });

  // New with #1580, so their goldens are the driver's own, recorded from BGG's answers.
  it('fetchProduct for a Wingspan insert', async () => {
    expectGolden(
      golden('fetch-product-385692.json'),
      await firstValueFrom(driver.fetchProduct({ correlationId, externalId: 'thing:385692' })),
    );
  });

  it("fetchProductsForGame for Wingspan's accessories", async () => {
    const frames = await lastValueFrom(
      driver
        .fetchProductsForGame({
          correlationId,
          gameExternalId: 'thing:266192',
          limit: 20,
          offset: 0,
          productKinds: [],
        })
        .pipe(toArray()),
    );

    expectGolden(golden('products-game-266192.json'), frames);
  });
});
