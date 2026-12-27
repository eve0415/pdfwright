import type { PdfDifference, ValuePath, ValueSummary } from './pdfDifference.ts';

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
  /** What names the direct array or dictionary at the place in each document, once a value within it has needed the name. */
  sites: [string | undefined, string | undefined] | undefined;
}

/** A pair of values, at least one of them an indirect object, that is compared once and that many places can lead to. */
export interface PairPlace {
  readonly kind: 'pair';
  /** The place that first led to it. */
  readonly from: Place;
  /** What names the value in each document. */
  readonly sites: readonly [string, string];
  /** The first step, by a place within the pair, of a way to a pair of its component met before it; undefined for the first pair of a component. */
  up: { readonly place: Place; readonly to: PairPlace } | undefined;
  /** Its component, once every pair of it has been compared; undefined before that. */
  component: Component | undefined;
}

/** What a finding rests on: `unlessRead`, where given, is the key of a pair of contents that the walk could not read with the resources of its page, or of none, so that nothing differs there if a page reads the pair, which then tells what does. */
export interface Resting {
  readonly unlessRead?: string | undefined;
}

/** A value that cannot be read, or a key that a dictionary holds more than once in one document and not in the other, at a place in the compared values. */
export type GraphFinding =
  | ({ readonly kind: 'undecodable'; readonly place: Place; readonly document: 'a' | 'b'; readonly reason: string } & Resting)
  | ({ readonly kind: 'ambiguous-duplicate-key'; readonly place: Place; readonly document: 'a' | 'b'; readonly key: Uint8Array } & Resting);

/** What a component's values lead to that differs: a difference, or a pair of another component that differs. */
export type Found =
  | ({ readonly kind: 'mismatch'; readonly place: Place; readonly a: ValueSummary; readonly b: ValueSummary } & Resting)
  | GraphFinding
  | { readonly kind: 'pair'; readonly place: Place; readonly to: PairPlace };

/** Pairs that lead to each other and differ, a strongly connected component of the graph of pairs: whatever one of them leads to, all of them do. */
export interface Component {
  /** In the order they were found. */
  readonly found: ReadonlyArray<Found>;
}

/** Where a later walk finds, through a pair compared already, what the walk that compared it found at `to` in the pair's component. */
interface AgainPlace {
  readonly kind: 'again';
  /** Where the later walk met the pair. */
  readonly from: Place;
  readonly entry: PairPlace;
  readonly to: Place;
}

/** The place that a path of its own leads to from another place. */
interface BelowPlace {
  readonly kind: 'below';
  readonly from: Place;
  readonly to: Place;
}

/**
 * A place in a compared value, held as links to the places above it, so that every place on a long chain, such as the items of an outline, shares the links of those before it.
 * A difference holds its place and spells the path only when it is read, since n differences along one chain would hold paths of n²/2 keys together (CWE-770).
 */
export type Place = RootPlace | LinkPlace | PairPlace | AgainPlace | BelowPlace;

export const rootPlace = (path: ValuePath): RootPlace => ({ kind: 'root', path });

export const linkPlace = (parent: Place, key: string | number): LinkPlace => ({ kind: 'link', parent, key, sites: undefined });

export const belowPlace = (from: Place, to: Place): BelowPlace => ({ kind: 'below', from, to });

type Keys = Array<string | number>;

/** The keys from the nearest place above that is no link, last first, and that place. */
const keysAbove = (place: Place): { readonly keys: Keys; readonly base: Exclude<Place, LinkPlace> } => {
  const keys: Keys = [];
  let at = place;
  while (at.kind === 'link') {
    keys.push(at.key);
    at = at.parent;
  }
  return { keys, base: at };
};

// The keys of a way from a pair to a place of its component, last first. The place hangs below the pairs that led to it, up to the component's first pair, which every pair of the component leads up to, so the way goes up from the pair until it meets one of those.
const routeKeys = (entry: PairPlace, to: Place): Keys => {
  const keys: Keys = [];
  const reached = new Map<PairPlace, number>();
  for (let at: Place | undefined = to; at !== undefined;) {
    const above = keysAbove(at);
    for (const key of above.keys) {
      keys.push(key);
    }
    at = undefined;
    if (above.base.kind === 'pair') {
      reached.set(above.base, keys.length);
      at = above.base.up === undefined ? undefined : above.base.from;
    }
  }
  const hops: Array<Keys> = [];
  let pair = entry;
  while (pair.up !== undefined && !reached.has(pair)) {
    hops.push(keysAbove(pair.up.place).keys);
    pair = pair.up.to;
  }
  return [...keys.slice(0, reached.get(pair)), ...hops.toReversed().flat()];
};

/** The path of a place, as a new array. */
export const pathOf = (place: Place): ValuePath => {
  // The keys of each part of the path, last part first and each part's last key first.
  const parts: Array<Keys> = [];
  const pending = [place];
  for (let at = pending.pop(); at !== undefined; at = pending.pop()) {
    const { keys, base } = keysAbove(at);
    parts.push(keys);
    if (base.kind === 'root') {
      parts.push(base.path.toReversed());
      continue;
    }
    pending.push(base.from);
    if (base.kind === 'again') {
      parts.push(routeKeys(base.entry, base.to));
    } else if (base.kind === 'below') {
      pending.push(base.to);
    }
  }
  return parts.flat().toReversed();
};

// Holds a difference's place out of sight: the property is not enumerable, so no copy or JSON of the difference has it.
const PLACE: unique symbol = Symbol('place');

interface Placed {
  readonly [PLACE]: Place;
}

const SPELLED = {
  configurable: true,
  enumerable: true,
  get(this: Placed): ValuePath {
    return pathOf(this[PLACE]);
  },
} satisfies PropertyDescriptor;

type Spelled<Key extends 'path' | 'where'> = Readonly<Record<Key, ValuePath>>;

function spell<Fields extends object, Key extends 'path' | 'where'>(fields: Fields, key: Key, place: Place): asserts fields is Fields & Spelled<Key> {
  Object.defineProperty(fields, PLACE, { value: place });
  Object.defineProperty(fields, key, SPELLED);
}

/**
 * The fields of a difference with its `path`, a getter that spells the path of its place.
 * Every difference shares the one getter, which reads the place from the difference, and no field is redefined: a getter that closes over its place, or one that replaces a value, would make V8 keep each difference as a hash table of about five times the size.
 */
export const withPath = <const Fields extends object>(fields: Fields, place: Place): Fields & Spelled<'path'> => {
  spell(fields, 'path', place);
  return fields;
};

/** The fields of a difference with its `where`, as `withPath`. */
export const withWhere = <const Fields extends object>(fields: Fields, place: Place): Fields & Spelled<'where'> => {
  spell(fields, 'where', place);
  return fields;
};

/** The difference that a finding of a walk is, where the walk started at `within`. */
export const findingDifference = (found: GraphFinding, within: Place): PdfDifference => {
  const where = belowPlace(within, found.place);
  return found.kind === 'undecodable'
    ? withWhere({ kind: 'undecodable', document: found.document, reason: found.reason }, where)
    : withWhere({ kind: 'ambiguous-duplicate-key', key: found.key, document: found.document }, where);
};
