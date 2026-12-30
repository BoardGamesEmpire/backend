import { InvalidExternalIdError } from '@boardgamesempire/gateway-driver-contract';
import type { BggIdScheme } from './bgg-id';
import { bggNumberOf, formatBggId, isBggId, parseBggGameId, parseBggId } from './bgg-id';

const SCHEMES: readonly BggIdScheme[] = ['thing', 'family', 'version'];

/** What `parse` throws, so a case can check the error's type and its text. */
const refusal = (scheme: BggIdScheme, externalId: string): unknown => {
  try {
    return parseBggId(scheme, externalId);
  } catch (err) {
    return err;
  }
};

describe('BGG ids by numbering scheme (#1567)', () => {
  it.each(SCHEMES)('a %s id survives being formatted and parsed', (scheme) => {
    const id = formatBggId(scheme, 118267);

    expect(id).toBe(`${scheme}:118267`);
    expect(parseBggId(scheme, `${scheme}:118267`)).toBe(id);
    expect(bggNumberOf(parseBggId(scheme, `${scheme}:118267`))).toBe(118267);
  });

  it('keeps one number apart in two schemes', () => {
    expect(formatBggId('thing', 118267)).not.toBe(formatBggId('family', 118267));
  });

  it.each([Number.NaN, 0, -3, 1.5, Number.MAX_SAFE_INTEGER + 1])('gives no id for %p, which BGG never uses', (n) => {
    expect(formatBggId('thing', n)).toBeUndefined();
  });

  it.each(['13', 'family:13', 'version:13', 'game:13', 'boardgame:13', 'thing', 'thing:', ':13', 'Thing:13', ''])(
    'refuses %p where a thing is expected, naming the scheme it expected',
    (externalId) => {
      const err = refusal('thing', externalId);

      expect(err).toBeInstanceOf(InvalidExternalIdError);
      expect(err).toHaveProperty(
        'message',
        `Invalid BGG externalId: '${externalId}' — expected 'thing:' and a positive integer`,
      );
    },
  );

  // Any signed-in user names an external ID through the expansions route
  // (#1067). Number() reads most of these as an id, so BGG would be asked for
  // another thing than the one named, and its list cached under this spelling.
  it.each([
    'thing:0',
    'thing:-1',
    'thing:1.5',
    'thing:1.0',
    'thing:0x10',
    'thing:1e3',
    'thing:016',
    'thing: 16',
    'thing:16 ',
    ' thing:16',
    'thing:16\n',
    'thing:thing:16',
    'thing:not-a-number',
    'thing:99999999999999999999',
  ])('refuses %p, whose number is not written as BGG writes it (#1067)', (externalId) => {
    expect(refusal('thing', externalId)).toBeInstanceOf(InvalidExternalIdError);
  });

  // A game is a thing, or an RPG line, which BGG numbers as a family (#1575).
  it.each(['thing:13', 'family:118267'])("reads %p as a game's id", (externalId) => {
    expect(parseBggGameId(externalId)).toBe(externalId);
  });

  it.each([
    ['13', "'thing:' or 'family:'"],
    ['version:13', "'thing:' or 'family:'"],
    ['thing:0', "'thing:'"],
    ['family:abc', "'family:'"],
    ['family:0', "'family:'"],
  ])("refuses %p as a game's id, expecting %s", (externalId, expected) => {
    expect(() => parseBggGameId(externalId)).toThrow(`expected ${expected} and a positive integer`);
    expect(() => parseBggGameId(externalId)).toThrow(InvalidExternalIdError);
  });

  it('tells an id of one scheme from another', () => {
    expect(isBggId('thing', 'thing:13')).toBe(true);
    expect(isBggId('thing', 'family:13')).toBe(false);
  });
});
