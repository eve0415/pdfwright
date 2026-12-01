import type { TrueTypeFont } from '../fontFile/parseTrueTypeFont.ts';
import type { TrueTypeInternals } from '../fontFile/trueTypeInternals.ts';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { isVariationSelector, trueTypeInternalsOf } from '../fontFile/trueTypeInternals.ts';

import { baseGlyph, sequenceGlyph } from './textUnits.ts';

/** A run of text and the index in the fonts given of the font that shows it, or undefined when no font maps its characters. */
export interface FontRun {
  readonly font: number | undefined;
  readonly text: string;
}

interface Candidate {
  readonly font: TrueTypeFont;
  readonly internals: TrueTypeInternals;
}

// Whether a font draws a unit with the glyph show gives it: for a character and the selector after it, the glyph its format 14 subtable gives the sequence.
const drawsAll = (candidate: Candidate, codePoint: number, selector: number | undefined): boolean =>
  (selector === undefined ? baseGlyph(candidate.font, codePoint) : (sequenceGlyph(candidate.font, candidate.internals, codePoint, selector) ?? 0)) !== 0;

// Whether a font draws the character of a unit alone, as show does for a sequence the font does not list.
const drawsBase = (candidate: Candidate, codePoint: number): boolean => baseGlyph(candidate.font, codePoint) !== 0;

/**
 * Splits text into runs by the font that shows each character, segmenting it as `textWidth` measures and `show` draws it: a character with the variation selector after it is one unit.
 * A unit stays in the font of the unit before it when that font maps all of it, the variation sequence included; otherwise it takes the first font that does, or, when no font maps the sequence, the font before it or the first font that maps the character alone, which `show` then draws with the character's own glyph.
 * A unit no font maps, an unpaired surrogate included, is in a run whose font is undefined. A variation selector with nothing before it stays in the run it falls in, so the runs' texts join back to the text; `show` drops it.
 * Each distinct unit is looked up in every font once, so the work is the text's length plus its distinct units times the fonts.
 * Throws InvalidArgumentError for a font `parseTrueTypeFont` did not return.
 */
export const splitByFont = (text: string, fonts: ReadonlyArray<TrueTypeFont>): ReadonlyArray<FontRun> => {
  const candidates = fonts.map((font): Candidate => {
    const internals = trueTypeInternalsOf(font);
    if (internals === undefined) {
      throw new InvalidArgumentError('splitByFont accepts only fonts parseTrueTypeFont read');
    }
    return { font, internals };
  });
  const characters = Array.from(text);
  const runs: Array<{ font: number | undefined; text: string }> = [];
  let current: number | undefined;
  const first = new Map<string, { readonly all: number; readonly base: number }>();
  // Variation selectors read before the first unit, which join its run.
  let leading = '';
  for (let index = 0; index < characters.length; index++) {
    const character = characters[index] ?? '';
    const codePoint = character.codePointAt(0) ?? 0;
    const last = runs.at(-1);
    // A selector right after a character is read with it below, so one met here has nothing before it.
    if (isVariationSelector(codePoint)) {
      if (last === undefined) {
        leading += character;
      } else {
        last.text += character;
      }
      continue;
    }
    const next = characters[index + 1] ?? '';
    const selector = isVariationSelector(next.codePointAt(0) ?? 0) ? next.codePointAt(0) : undefined;
    // The first font that draws the unit, and the first that draws its character alone, depend on the unit only, so each distinct unit scans the fonts once.
    const key = selector === undefined ? character : character + next;
    let firsts = first.get(key);
    if (firsts === undefined) {
      firsts = {
        all: candidates.findIndex(candidate => drawsAll(candidate, codePoint, selector)),
        base: candidates.findIndex(candidate => drawsBase(candidate, codePoint)),
      };
      first.set(key, firsts);
    }
    const stay = current === undefined ? undefined : candidates[current];
    let font: number | undefined;
    if (stay !== undefined && drawsAll(stay, codePoint, selector)) {
      font = current;
    } else if (firsts.all !== -1) {
      font = firsts.all;
    } else if (stay !== undefined && drawsBase(stay, codePoint)) {
      font = current;
    } else {
      font = firsts.base === -1 ? undefined : firsts.base;
    }
    const unit = selector === undefined ? character : character + next;
    if (selector !== undefined) {
      index++;
    }
    if (last === undefined) {
      runs.push({ font, text: leading + unit });
    } else if (last.font === font) {
      last.text += unit;
    } else {
      runs.push({ font, text: unit });
    }
    current = font;
  }
  if (runs.length === 0 && leading.length > 0) {
    runs.push({ font: undefined, text: leading });
  }
  return runs.map(run => Object.freeze({ font: run.font, text: run.text }));
};
