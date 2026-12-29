import { InvalidExternalIdError } from '@boardgamesempire/gateway-driver-contract';

/**
 * BGG's numbering schemes. It numbers things, families and versions
 * separately: family 118267 is the Dungeon Crawler Carl RPG line, and thing
 * 118267 an unrelated video game (#1567).
 */
export type BggIdScheme = 'family' | 'thing' | 'version';

/**
 * A BGG id as the driver sends and receives it: its number behind the scheme
 * that numbers it. The scheme never says what type of item it is, since BGG
 * lists one thing under several types and reclassifies items, which would
 * change the id.
 */
export type BggId<Scheme extends BggIdScheme = BggIdScheme> = `${Scheme}:${number}`;

export type BggThingId = BggId<'thing'>;
export type BggFamilyId = BggId<'family'>;
export type BggVersionId = BggId<'version'>;

/**
 * The one place an id is written. Undefined for a number BGG never uses as an
 * id, such as the NaN a missing `id` attribute reads as, so the caller leaves
 * that item out.
 */
export function formatBggId<Scheme extends BggIdScheme>(scheme: Scheme, id: number): BggId<Scheme> | undefined {
  return Number.isSafeInteger(id) && id > 0 ? `${scheme}:${id}` : undefined;
}

/**
 * The one place an external id the driver receives is read. `scheme` is the
 * one the caller can use, so an id of another scheme is refused like an
 * unprefixed one.
 *
 * Only digits with no leading zero pass, as IGDB's ids do (#1067): Number()
 * alone reads `1e3` or `0x10` as an id, so BGG would be asked for another
 * thing than the one named, and its list cached under that other spelling.
 *
 * It throws synchronously, for use inside `defer(() => ...)` factories, where
 * it surfaces as an Observable error. A refused id throws
 * InvalidExternalIdError, so a fetch can answer it NOT_FOUND (#970).
 */
export function parseBggId<Scheme extends BggIdScheme>(scheme: Scheme, externalId: string): BggId<Scheme> {
  const digits = externalId.startsWith(`${scheme}:`) ? externalId.slice(scheme.length + 1) : '';
  const id = /^[1-9]\d*$/.test(digits) ? formatBggId(scheme, Number(digits)) : undefined;

  if (id === undefined) {
    throw invalidBggId(externalId, `'${scheme}:'`);
  }

  return id;
}

function invalidBggId(externalId: string, expected: string): InvalidExternalIdError {
  return new InvalidExternalIdError(
    `Invalid BGG externalId: '${externalId}' — expected ${expected} and a positive integer`,
  );
}

/**
 * The one place a game's external id is read: a thing's, or an RPG line's,
 * which BGG numbers as a family (#1575). It throws as `parseBggId` does. A
 * family id may still name a family that is no RPG line, which only BGG can
 * tell.
 */
export function parseBggGameId(externalId: string): BggFamilyId | BggThingId {
  if (externalId.startsWith('family:')) {
    return parseBggId('family', externalId);
  }

  if (externalId.startsWith('thing:')) {
    return parseBggId('thing', externalId);
  }

  throw invalidBggId(externalId, "'thing:' or 'family:'");
}

/** The number behind an id's scheme: what BGG's API and its page URLs take. */
export function bggNumberOf(id: BggId): number {
  return Number(id.slice(id.indexOf(':') + 1));
}

/** Whether an id belongs to `scheme`. */
export function isBggId<Scheme extends BggIdScheme>(scheme: Scheme, id: BggId): id is BggId<Scheme> {
  return id.startsWith(`${scheme}:`);
}
