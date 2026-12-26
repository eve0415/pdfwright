/** The links a value of a RecencyMap carries to the values used just before and just after it; both are undefined while the value is in no RecencyMap. */
export interface RecencyLinks<V> {
  older: V | undefined;
  newer: V | undefined;
}

/**
 * A map whose values are kept in order of use, oldest first, as a Map keeps its keys in order of insertion, where making a value the newest costs constant time however many values the map holds.
 * Each value carries its own links, so that keeping it allocates nothing, and its own key, which the function given to the constructor reads; a value is in at most one RecencyMap at a time, and its key does not change while it is in one.
 * Each method leaves the same keys in the same order, with the same values, as the Map operations its comment names would leave in a Map.
 */
export class RecencyMap<K, V extends RecencyLinks<V>> {
  // Invariant: `index` holds exactly the values of the list that runs from `first` through each value's `newer` to `last`, each under the key `keyOf` reads from it, and each value's `older` names the value before it; the list's order is the order in which a Map given the same operations would iterate its keys; a value that leaves the list has both links cleared, so that nothing it held stays reachable through it.
  private readonly index = new Map<K, V>();
  private first: V | undefined = undefined;
  private last: V | undefined = undefined;
  private readonly keyOf: (value: V) => K;

  constructor(keyOf: (value: V) => K) {
    this.keyOf = keyOf;
  }

  /** As Map.get. */
  get(key: K): V | undefined {
    return this.index.get(key);
  }

  /** As Map.set under the value's key: a new key becomes the newest, and a key already present keeps its place and takes the value, which takes the links of the value it replaces. */
  set(value: V): void {
    const key = this.keyOf(value);
    const present = this.index.get(key);
    if (present === undefined) {
      this.index.set(key, value);
      this.link(value);
    } else if (present !== value) {
      this.index.set(key, value);
      this.replace(present, value);
    }
  }

  /** As Map.delete followed by Map.set under the value's key: the key becomes the newest, with the value. */
  setNewest(value: V): void {
    const key = this.keyOf(value);
    const present = this.index.get(key);
    if (present === undefined) {
      this.index.set(key, value);
      this.link(value);
    } else if (present !== value) {
      this.index.set(key, value);
      this.unlink(present);
      this.link(value);
    } else if (value !== this.last) {
      this.unlink(value);
      this.link(value);
    }
  }

  /** As Map.delete. */
  delete(key: K): boolean {
    const present = this.index.get(key);
    if (present === undefined) {
      return false;
    }
    this.index.delete(key);
    this.unlink(present);
    return true;
  }

  /** The oldest value, the one whose key a Map would iterate first; undefined when the map is empty. */
  oldest(): V | undefined {
    return this.first;
  }

  /** The keys, oldest first; the map must not change during the iteration. */
  *keys(): Generator<K, void, undefined> {
    for (let value = this.first; value !== undefined; value = value.newer) {
      yield this.keyOf(value);
    }
  }

  // Links a value that is in no list after the newest one.
  private link(value: V): void {
    value.older = this.last;
    value.newer = undefined;
    if (this.last === undefined) {
      this.first = value;
    } else {
      this.last.newer = value;
    }
    this.last = value;
  }

  // Puts a value that is in no list in the place of one that is, and clears the links of the one it replaces.
  private replace(present: V, value: V): void {
    const { older, newer } = present;
    value.older = older;
    value.newer = newer;
    if (older === undefined) {
      this.first = value;
    } else {
      older.newer = value;
    }
    if (newer === undefined) {
      this.last = value;
    } else {
      newer.older = value;
    }
    present.older = undefined;
    present.newer = undefined;
  }

  private unlink(value: V): void {
    const { older, newer } = value;
    if (older === undefined) {
      this.first = newer;
    } else {
      older.newer = newer;
    }
    if (newer === undefined) {
      this.last = older;
    } else {
      newer.older = older;
    }
    value.older = undefined;
    value.newer = undefined;
  }
}
