import type { Prisma } from '@bge/database';

/**
 * The scalar fields a DataGateway fills on a game that another one brought
 * first (#927), as a select, so each one the import can fill is also read.
 */
export const FILLABLE_SCALARS = {
  averageRating: true,
  bayesRating: true,
  complexity: true,
  description: true,
  image: true,
  maxPlayers: true,
  maxPlayTime: true,
  minAge: true,
  minPlayers: true,
  minPlayTime: true,
  publishYear: true,
  ratingsCount: true,
  thumbnail: true,
} as const satisfies Prisma.GameSelect;

type FillableScalar = keyof typeof FILLABLE_SCALARS;

/** What a stored game holds in the fields an import can fill. */
export type StoredScalars = Prisma.GameGetPayload<{ select: typeof FILLABLE_SCALARS }>;

/** The scalar fields an import writes, as its DataGateway sent them. */
export type ScalarInput = Pick<Prisma.GameCreateInput, 'contentType' | 'title' | FillableScalar>;

/**
 * The fields that only make sense together: a minimum from one DataGateway with
 * a maximum from another can be a range nothing fits, and an average says
 * nothing without the count behind it. Every other field stands alone.
 */
const FILLED_TOGETHER: readonly (readonly FillableScalar[])[] = [
  ['minPlayers', 'maxPlayers'],
  ['minPlayTime', 'maxPlayTime'],
  ['averageRating', 'bayesRating', 'ratingsCount'],
];

const FILLED_ALONE: readonly FillableScalar[] = [
  'complexity',
  'description',
  'image',
  'minAge',
  'publishYear',
  'thumbnail',
];

/**
 * The scalar fields to write so that only what the game lacks is filled (#927).
 * Fields that belong together are filled when the game has none of them. A
 * field the DataGateway sent nothing for is left out, so an import that brings
 * nothing new answers no key at all. The title and the content type are never
 * in it: a game always has the first, and the caller settles the second.
 */
export function emptyScalarsOnly(stored: StoredScalars, incoming: ScalarInput): Partial<ScalarInput> {
  const filled: Partial<ScalarInput> = {};
  const fill = <K extends FillableScalar>(field: K) => {
    if (!isEmpty(incoming[field])) {
      filled[field] = incoming[field];
    }
  };

  for (const fields of [...FILLED_TOGETHER, ...FILLED_ALONE.map((field) => [field])]) {
    if (fields.every((field) => isEmpty(stored[field]))) {
      fields.forEach(fill);
    }
  }

  return filled;
}

/** No value, or no text. 0 is a value. */
function isEmpty(value: number | string | null | undefined): boolean {
  return value === null || value === undefined || value === '';
}
