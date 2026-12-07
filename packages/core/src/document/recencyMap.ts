// An entry of a RecencyMap, linked to the entries used just before and just after it.
interface Node<K, V> {
  readonly key: K;
  value: V;
  older: Node<K, V> | undefined;
  newer: Node<K, V> | undefined;
}

/** An entry of a RecencyMap as its oldest() returns it. */
export interface RecencyEntry<K, V> {
  readonly key: K;
  readonly value: V;
}

/**
 * A map whose entries are kept in order of use, oldest first, as a Map keeps its keys in order of insertion, where making an entry the newest costs constant time however many entries the map holds.
 * Each method leaves the same entries in the same order as the Map operations its comment names would leave in a Map.
 */
export class RecencyMap<K, V> {
  // Invariant: `nodes` holds exactly the nodes of the list that runs from `first` through each node's `newer` to `last`, each node's `older` naming the node before it, and the list's order is the order in which a Map given the same operations would iterate its keys.
  private readonly nodes = new Map<K, Node<K, V>>();
  private first: Node<K, V> | undefined = undefined;
  private last: Node<K, V> | undefined = undefined;

  get size(): number {
    return this.nodes.size;
  }

  /** As Map.get. */
  get(key: K): V | undefined {
    return this.nodes.get(key)?.value;
  }

  /** As Map.set: a new key becomes the newest entry, and a key already present keeps its place and takes the value. */
  set(key: K, value: V): void {
    const node = this.nodes.get(key);
    if (node === undefined) {
      this.append({ key, value, older: undefined, newer: undefined });
    } else {
      node.value = value;
    }
  }

  /** As Map.delete followed by Map.set: the key becomes the newest entry, with the value. */
  setNewest(key: K, value: V): void {
    const node = this.nodes.get(key);
    if (node === undefined) {
      this.append({ key, value, older: undefined, newer: undefined });
      return;
    }
    node.value = value;
    if (node !== this.last) {
      this.unlink(node);
      this.link(node);
    }
  }

  /** As Map.delete. */
  delete(key: K): boolean {
    const node = this.nodes.get(key);
    if (node === undefined) {
      return false;
    }
    this.nodes.delete(key);
    this.unlink(node);
    return true;
  }

  /** The oldest entry, the first a Map would iterate; undefined when the map is empty. */
  oldest(): RecencyEntry<K, V> | undefined {
    return this.first;
  }

  /** The keys, oldest first, as Map.keys iterates them; the map must not change during the iteration. */
  *keys(): Generator<K, void, undefined> {
    for (let node = this.first; node !== undefined; node = node.newer) {
      yield node.key;
    }
  }

  private append(node: Node<K, V>): void {
    this.nodes.set(node.key, node);
    this.link(node);
  }

  // Links a node that is in no list after the newest one.
  private link(node: Node<K, V>): void {
    node.older = this.last;
    node.newer = undefined;
    if (this.last === undefined) {
      this.first = node;
    } else {
      this.last.newer = node;
    }
    this.last = node;
  }

  private unlink(node: Node<K, V>): void {
    if (node.older === undefined) {
      this.first = node.newer;
    } else {
      node.older.newer = node.newer;
    }
    if (node.newer === undefined) {
      this.last = node.older;
    } else {
      node.newer.older = node.older;
    }
    node.older = undefined;
    node.newer = undefined;
  }
}
