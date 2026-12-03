type ByChain<Chain extends object, Value> = WeakMap<Chain, Map<string, Value>>;

/**
 * Values kept for one walk by a colour space, a resource chain and a key, up to a limit.
 * A space or chain that is an object, such as a parsed colour space that the parsed-object cache may drop and parse again as a new object, is held weakly, so that keeping a value keeps no parsed object alive; only family names and the absent space are held strongly.
 */
export class KeptResolutions<Space extends object, Chain extends object, Value> {
  private readonly limit: number;
  private objects = new WeakMap<Space, ByChain<Chain, Value>>();
  private names = new Map<string | undefined, ByChain<Chain, Value>>();
  private count = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  /** The entries held strongly: one for each family name, or the absent space, that a value is kept for. */
  get strongEntries(): number {
    return this.names.size;
  }

  get(space: Space | string | undefined, chain: Chain, key: string): Value | undefined {
    return this.byChain(space)?.get(chain)?.get(key);
  }

  /** Keeps `value`, unless `limit` values are kept already; returns whether it kept it. */
  set(space: Space | string | undefined, chain: Chain, key: string, value: Value): boolean {
    if (this.count >= this.limit) {
      return false;
    }
    let byChain = this.byChain(space);
    if (byChain === undefined) {
      byChain = new WeakMap();
      if (typeof space === 'object') {
        this.objects.set(space, byChain);
      } else {
        this.names.set(space, byChain);
      }
    }
    let byKey = byChain.get(chain);
    if (byKey === undefined) {
      byKey = new Map();
      byChain.set(chain, byKey);
    }
    byKey.set(key, value);
    this.count++;
    return true;
  }

  clear(): void {
    this.objects = new WeakMap();
    this.names = new Map();
    this.count = 0;
  }

  private byChain(space: Space | string | undefined): ByChain<Chain, Value> | undefined {
    return typeof space === 'object' ? this.objects.get(space) : this.names.get(space);
  }
}
