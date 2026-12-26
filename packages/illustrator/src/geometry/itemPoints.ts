import type { PathGeometry } from '../model/illustratorDocument.ts';

import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';

/** The default of `maxItemPoints`, 2,097,152. */
export const DEFAULT_MAX_ITEM_POINTS: number = 2 ** 21;

/** The points of the items of a call, counted against `maxItemPoints` before each item is built or added (CWE-770): across the placements of `convertPageToItems`, or over the glyphs of an `outlineText` label. */
export class ItemPoints {
  private readonly maxItemPoints: number;
  private readonly caller: string;
  private counted = 0;
  private held = 0;

  /** `caller` names the function whose refusal the IllustratorResourceLimitError reports. */
  constructor(maxItemPoints: number, caller: string) {
    this.maxItemPoints = maxItemPoints;
    this.caller = caller;
  }

  /** Counts `points` more, or throws IllustratorResourceLimitError `max-item-points` where they would take the call past `maxItemPoints`. */
  count(points: number): void {
    this.ensure(points);
    this.counted += points;
  }

  /** Throws IllustratorResourceLimitError `max-item-points` where `points` more would take the call past `maxItemPoints` with the points held, counting none of them, so that items can be checked before they are built. */
  ensure(points: number): void {
    if (points > this.maxItemPoints - this.counted - this.held) {
      throw new IllustratorResourceLimitError('max-item-points', `${this.caller}: the items' points exceed maxItemPoints (${String(this.maxItemPoints)})`);
    }
  }

  /** Holds `points` more against `maxItemPoints` for geometry kept before the result holds it, or throws IllustratorResourceLimitError `max-item-points` where they would take the call past it. */
  hold(points: number): void {
    this.ensure(points);
    this.held += points;
  }

  /** Stops holding `points` that `hold` held, once the result counts their geometry or nothing keeps it. */
  release(points: number): void {
    this.held -= points;
  }

  /** Counts the control points of a geometry: a subpath's start, and the end point and control points of each of its segments. */
  countGeometry(geometry: PathGeometry): void {
    let points = 0;
    for (const { segments } of geometry.subpaths) {
      points++;
      for (const { kind } of segments) {
        points += kind === 'curve' ? 3 : kind === 'quadratic' ? 2 : 1;
      }
    }
    this.count(points);
  }
}
