import type { CoverEvent } from '../../content/contentEvents.ts';
import type { PlateGroup } from '../../content/graphicsState.ts';
import type { PlateSet, TextPlates } from '../../content/plates.ts';
import type { Bounds, CoverIndex } from './coverIndex.ts';

import { ALL_PLATES, blendedPlates, convertedGroup, enclosedIn, isolatedGroup, PROCESS_PLATES, THE_PAGE } from '../../content/plates.ts';

import { placeIn } from './coverIndex.ts';

// The comparisons with the fills below glyphs that one page makes, past which every glyph is taken to have ink below it.
const MAX_BELOW_COMPARISONS = 4_000_000;

/** Text as the fills around it are tested against it: the plates its glyphs are painted on, and the innermost group around it that changes them. */
export interface PrintedText {
  readonly plates: TextPlates;
  readonly group: PlateGroup | undefined;
}

/** Whether a glyph changes the ink below it at a point on one of the plates in `left`, those that no fill after it replaces there. */
export type GapTest = (x: number, y: number, left: PlateSet) => boolean;

const everywhere: GapTest = () => true;

// The plates a fill leaves ink on for content in `group`: any process plate where the result of a group around the fill alone is converted.
const inksOutside = ({ inks, group: around }: CoverEvent, group: PlateGroup | undefined): PlateSet => {
  const converted = convertedGroup(around);
  return inks === 0 || converted === undefined || enclosedIn(group, converted) ? inks : inks | PROCESS_PLATES;
};

// The plates of text as what lies outside one of the groups around it has them, where `covered` says whether a fill in the group lies over the text; undefined where the group covers what is outside it with or without the text.
const outsideGroup = (plates: TextPlates, { isolated, knockout, blendMode }: PlateGroup, covered: () => boolean): TextPlates | undefined => {
  let composited = plates;
  if (isolated) {
    if (covered()) {
      return undefined;
    }
    // 11.4.5: the content of an isolated group is composited with a transparent backdrop, so the group has a colour on every plate where it is painted, whatever its paints overprint.
    composited = { ...plates, replaces: ALL_PLATES, changes: ALL_PLATES };
  } else if (knockout && !covered()) {
    // 11.4.6: Ghostscript 10.05.1 has an overprinting paint in a knockout group erase every plate below the group, which MuPDF 1.25.1 and Poppler 25.03 do not.
    composited = { ...plates, changes: ALL_PLATES };
  }
  return blendedPlates(blendMode, composited);
};

/** The opaque rectangle fills of a page in content order, read for the ink below a glyph, in which the glyph can leave a gap. */
export class FillsBelow {
  /** The plates any of the fills can leave ink on. */
  readonly inks: PlateSet;
  private readonly covers: ReadonlyArray<CoverEvent>;
  private comparisons = 0;

  constructor(covers: ReadonlyArray<CoverEvent>) {
    this.covers = covers;
    this.inks = covers.reduce((all, cover) => {
      const inks = inksOutside(cover, undefined);
      return all | inks;
    }, 0);
  }

  /**
   * Tests text within the bounds against the first `count` fills, each of which shows its ink at a point on the plates no later one of them replaces; `later` holds the fills after the text.
   * Once the page has made MAX_BELOW_COMPARISONS comparisons of a fill with bounds or a point, there is ink everywhere, so that the work is bounded and the page still read (CWE-400).
   */
  gapsIn(text: PrintedText, later: CoverIndex, { count, bounds }: { readonly count: number; readonly bounds: Bounds | undefined }): GapTest {
    this.comparisons += count;
    if (bounds === undefined || this.comparisons > MAX_BELOW_COMPARISONS) {
      return everywhere;
    }
    const near = this.covers
      .slice(0, count)
      .filter(({ rectangle: [left, bottom, right, top] }) => left <= bounds.right && right >= bounds.left && bottom <= bounds.top && top >= bounds.bottom)
      .toReversed();
    return (x, y, left) => {
      this.comparisons += near.length;
      if (this.comparisons > MAX_BELOW_COMPARISONS) {
        return true;
      }
      let { plates, group } = text;
      let shown = ALL_PLATES;
      // Where the innermost isolated group of a fill over the point begins, whose opaque result hides what is before it.
      let hiddenBefore = 0;
      for (const cover of near) {
        if (cover.sequence < hiddenBefore) {
          return false;
        }
        for (; group !== undefined && group.begin > cover.sequence; group = group.parent) {
          const around = group;
          const outside = outsideGroup(plates, around, () => later.left(x, y, THE_PAGE, around) === 0);
          if (outside === undefined) {
            return false;
          }
          plates = outside;
        }
        const place = placeIn(cover, x, y);
        if (place === 'outside') {
          continue;
        }
        const ink = inksOutside(cover, text.group) & shown;
        if (ink !== 0 && ((plates.mixes ? ALL_PLATES : ink) & plates.changes & left) !== 0) {
          return true;
        }
        if (place === 'inside') {
          shown &= ~cover.replaces;
          hiddenBefore = Math.max(hiddenBefore, isolatedGroup(cover.group)?.begin ?? 0);
        }
      }
      return false;
    };
  }
}

/**
 * Whether the fills after a glyph hide a point of it: they replace every plate it puts ink on there, and each other one it changes where ink shows below it, in which it leaves a gap.
 * The fills before it are the first `count` of `below`, and `bounds` gives the bounds of what is asked about at the first point where only such a gap can be left.
 */
export const coverTest = (
  text: PrintedText,
  later: CoverIndex,
  { below, count, bounds }: { readonly below: FillsBelow; readonly count: number; readonly bounds: () => Bounds | undefined },
): ((x: number, y: number) => boolean) => {
  const { plates, group } = text;
  const converted = convertedGroup(group);
  // The plates a gap can show on: those with ink among the ones the text changes, or any where a group around the text, or its blend mode, makes other plates of it.
  const plain = group === undefined && !plates.mixes;
  const changes = count === 0 || below.inks === 0 ? 0 : (group === undefined ? plates.changes : ALL_PLATES) & (plain ? below.inks : ALL_PLATES) & ~THE_PAGE;
  let gapAt: GapTest | undefined;
  return (x, y) => {
    // What the fills in a group leave of the text can end on every process plate where the result of the group is converted.
    const inks = converted === undefined || later.left(x, y, plates.inks, converted) === 0 ? plates.inks : plates.inks | PROCESS_PLATES;
    const replaced = later.replaced(x, y, inks);
    if (replaced === 0 || replaced === ALL_PLATES) {
      return replaced !== 0;
    }
    const left = later.left(x, y, changes & ~replaced);
    if (left === 0) {
      return true;
    }
    gapAt ??= below.gapsIn(text, later, { count, bounds: bounds() });
    return !gapAt(x, y, left);
  };
};
