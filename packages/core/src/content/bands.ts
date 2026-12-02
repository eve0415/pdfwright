/** The closed intervals [lows[i], highs[i]] of items 0 … n − 1. */
export interface Intervals {
  readonly lows: Float64Array;
  readonly highs: Float64Array;
}

/** The bands built over some intervals, or undefined, and the steps the build took. */
export interface BandsBuild {
  readonly bands: Bands | undefined;
  readonly steps: number;
}

/** Items listed by the equal bands of a range their closed intervals meet, so that a lookup at a value returns every item whose interval contains it, and some that do not. */
export class Bands {
  private readonly low: number;
  private readonly scale: number;
  private readonly count: number;
  private readonly offsets: Int32Array;
  private readonly items: Int32Array;

  private constructor(low: number, scale: number, offsets: Int32Array, items: Int32Array) {
    this.low = low;
    this.scale = scale;
    this.count = offsets.length - 1;
    this.offsets = offsets;
    this.items = items;
  }

  /**
   * Lists items `0 … lows.length − 1` by the bands of [low, high] their intervals [lows[i], highs[i]] meet, with as many bands as items or fewer, so that the lists hold at most `maxEntries` entries in all.
   * Returns undefined when one band would be all that fits, together with the steps the build took: one per interval for each count of bands tried, two per entry and one per band.
   */
  static build({ lows, highs }: Intervals, [low, high]: readonly [number, number], maxEntries: number): BandsBuild {
    let steps = 0;
    for (let count = lows.length; count > 1; count = Math.ceil(count / 2)) {
      const scale = count / (high - low);
      if (!Number.isFinite(scale) || scale <= 0) {
        return { bands: undefined, steps };
      }
      const band = (value: number): number => Math.min(count - 1, Math.max(0, Math.floor((value - low) * scale)));
      // Counting the entries first keeps a refused count of bands at one step per interval.
      let entries = 0;
      for (let item = 0; item < lows.length; item++) {
        entries += band(highs[item] ?? high) - band(lows[item] ?? low) + 1;
      }
      steps += lows.length;
      if (entries <= maxEntries) {
        const offsets = new Int32Array(count + 1);
        for (let item = 0; item < lows.length; item++) {
          const last = band(highs[item] ?? high);
          for (let index = band(lows[item] ?? low); index <= last; index++) {
            offsets[index + 1] = (offsets[index + 1] ?? 0) + 1;
          }
        }
        for (let index = 0; index < count; index++) {
          offsets[index + 1] = (offsets[index + 1] ?? 0) + (offsets[index] ?? 0);
        }
        const items = new Int32Array(entries);
        const filled = offsets.slice(0, count);
        for (let item = 0; item < lows.length; item++) {
          const last = band(highs[item] ?? high);
          for (let index = band(lows[item] ?? low); index <= last; index++) {
            const at = filled[index] ?? 0;
            items[at] = item;
            filled[index] = at + 1;
          }
        }
        return { bands: new Bands(low, scale, offsets, items), steps: steps + 2 * entries + count };
      }
    }
    return { bands: undefined, steps };
  }

  /** The band of a value: monotone in the value, so the bands of the ends of an interval hold the band of every value inside it. */
  band(value: number): number {
    return Math.min(this.count - 1, Math.max(0, Math.floor((value - this.low) * this.scale)));
  }

  /** The items listed in a band, in increasing order. */
  itemsOf(band: number): Int32Array {
    return this.items.subarray(this.offsets[band] ?? 0, this.offsets[band + 1] ?? 0);
  }
}
