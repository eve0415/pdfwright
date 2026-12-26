import type { ValuePath } from './pdfDifference.ts';

/** Where a comparison started, by its path from the page or document. */
interface RootPlace {
  readonly kind: 'root';
  readonly path: ValuePath;
}

/** An entry or item of the value at another place. */
export interface LinkPlace {
  readonly kind: 'link';
  readonly parent: Place;
  readonly key: string | number;
}

/**
 * A place in a compared value, held as links to the places above it, so that every place on a long chain, such as the items of an outline, shares the links of those before it.
 * A difference holds its place and spells the path only when it is read, since n differences along one chain would hold paths of n²/2 keys together (CWE-770).
 */
export type Place = RootPlace | LinkPlace;

export const rootPlace = (path: ValuePath): RootPlace => ({ kind: 'root', path });

export const linkPlace = (parent: Place, key: string | number): LinkPlace => ({ kind: 'link', parent, key });

/** The place that a path leads to from another place. */
export const placeWithin = (parent: Place, path: ValuePath): Place => {
  let place = parent;
  for (const key of path) {
    place = linkPlace(place, key);
  }
  return place;
};

/** The path of a place, as a new array. */
export const pathOf = (place: Place): ValuePath => {
  const keys: Array<string | number> = [];
  let at = place;
  while (at.kind === 'link') {
    keys.push(at.key);
    at = at.parent;
  }
  return [...at.path, ...keys.toReversed()];
};

// Holds a difference's place out of sight: the property is not enumerable, so no copy or JSON of the difference has it.
const PLACE: unique symbol = Symbol('place');

interface Placed {
  readonly [PLACE]: { readonly within: ValuePath; readonly place: Place };
}

const SPELLED = {
  configurable: true,
  enumerable: true,
  get(this: Placed): ValuePath {
    const { within, place } = this[PLACE];
    return [...within, ...pathOf(place)];
  },
} satisfies PropertyDescriptor;

type Spelled<Key extends 'path' | 'where'> = Readonly<Record<Key, ValuePath>>;

function spell<Fields extends object, Key extends 'path' | 'where'>(
  fields: Fields,
  key: Key,
  placed: Placed[typeof PLACE],
): asserts fields is Fields & Spelled<Key> {
  Object.defineProperty(fields, PLACE, { value: placed });
  Object.defineProperty(fields, key, SPELLED);
}

/**
 * The fields of a difference with its `path`, a getter that spells the path of its place.
 * Every difference shares the one getter, which reads the place from the difference, and no field is redefined: a getter that closes over its place, or one that replaces a value, would make V8 keep each difference as a hash table of about five times the size.
 */
export const withPath = <const Fields extends object>(fields: Fields, place: Place): Fields & Spelled<'path'> => {
  spell(fields, 'path', { within: [], place });
  return fields;
};

/** The fields of a difference with its `where`, as `withPath`, below the path `within`. */
export const withWhere = <const Fields extends object>(fields: Fields, within: ValuePath, place: Place): Fields & Spelled<'where'> => {
  spell(fields, 'where', { within, place });
  return fields;
};
